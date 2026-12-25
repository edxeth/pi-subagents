import { existsSync } from "node:fs";
import { herdrPlacementSetting, isMuxAvailable, resolveHerdrPlacementPolicy } from "../mux.ts";
import { getEntryCount } from "../session/session.ts";
import {
	type PersistedSubagentLaunchMetadata,
	type PersistedVerifierRunLaunchMetadata,
	type ResumeMode,
	resolveEffectiveSessionMode,
	type SubagentSessionMode,
	writeSubagentLaunchMetadataEntry,
	writeSubagentModelStateEntries,
} from "../session/session-files.ts";
import type { SubagentParamsInput } from "../types.ts";
import { launchedAppendSystemPrompt } from "./append-system.ts";
import { parseEnvString } from "../agents/agent-env.ts";
import { buildPersistedSubagentLaunchMetadata } from "./launch-metadata.ts";
import { freezeLaunchBlueprint, resolveForcedChildCwd } from "./launch-overrides.ts";
import { resolveSubagentNoSession, resolveSubagentParentClosePolicy, resolveSubagentWorktree } from "./policy.ts";
import {
	freshLaunchEnv,
	type PreparedSubagentLaunch,
	prepareSubagentLaunch,
	type SubagentLaunchContext,
} from "./prep.ts";
import { seedPreparedSubagentSession } from "./seed-child-session.ts";
import { buildSourceSkillLaunchArgs } from "./skills/skills.ts";
import {
	childFolderWorktree,
	keepFolderWorktreeForContinuedChild,
	type LaunchedChildWorktree,
	noOwnWorktree,
	prepareChildWorktree,
	type ProvisionedChildWorktree,
	provisionedOwnWorktree,
	runDiscardingOnFailure,
	type WorktreeFallback,
} from "../worktree/lifecycle/worktree-launch.ts";

interface CoordinationOptions {
	mode: ResumeMode;
	provisionedWorktree?: ProvisionedChildWorktree;
	verifierRun?: PersistedVerifierRunLaunchMetadata;
}

export interface CoordinatedSubagentLaunch {
	prepared: PreparedSubagentLaunch;
	forcedCwd: string | undefined;
	childCwd: string;
	sessionMode: SubagentSessionMode;
	noSession: boolean;
	directTask: boolean;
	launchMetadata: PersistedSubagentLaunchMetadata;
	envVars: Record<string, string>;
	skillLaunchArgs: string[];
	launchEntryCount: number;
	worktree: LaunchedChildWorktree | undefined;
	worktreeFallback: WorktreeFallback | undefined;
}

function resolveHerdrPlacement(mode: ResumeMode, agentEnv: Record<string, string>) {
	if (mode !== "interactive" || !isMuxAvailable()) return undefined;

	return resolveHerdrPlacementPolicy(herdrPlacementSetting(agentEnv) ?? herdrPlacementSetting());
}

function persistLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null,
	launchMetadata: PersistedSubagentLaunchMetadata,
) {
	if (existsSync(prepared.subagentSessionFile)) {
		if (seedMode === "fork") writeSubagentModelStateEntries(prepared.subagentSessionFile, launchMetadata);
		writeSubagentLaunchMetadataEntry(prepared.subagentSessionFile, launchMetadata);
	}
}

async function placeInWorktree(
	params: SubagentParamsInput,
	prepared: PreparedSubagentLaunch,
	ctx: SubagentLaunchContext,
) {
	if (params.forcedCwd || !resolveSubagentWorktree(prepared.agentDefs)) {
		return { worktree: undefined, fallback: undefined };
	}

	return prepareChildWorktree({
		agent: params.agent,
		sourceCwd: prepared.runtimePaths.targetCwdForSession,
		childSessionFile: prepared.subagentSessionFile,
		parentSessionFile: prepared.sessionFile,
		parentSessionId: ctx.sessionManager.getSessionId(),
	});
}

// WARNING: a worktree child runs in another folder, so its skills are named by path from the folder it was launched for.
async function placedSkillLaunchArgs(prepared: PreparedSubagentLaunch, inWorktree: boolean) {
	if (!inWorktree) return prepared.skillLaunchPlan.launchArgs;

	return buildSourceSkillLaunchArgs(prepared.skillLaunchPlan, {
		cwd: prepared.runtimePaths.targetCwdForSession,
		agentDir: prepared.runtimePaths.effectiveAgentConfigDir,
		extensionSpecs: prepared.effectiveExtensions,
		projectTrusted: prepared.projectTrusted,
	});
}

export async function coordinateSubagentLaunch(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: CoordinationOptions,
) {
	const prepared = await prepareSubagentLaunch(params, ctx, options.mode);
	freezeLaunchBlueprint(prepared);
	const { worktree, fallback } = await placeInWorktree(params, prepared, ctx);
	const forcedCwd = worktree?.childCwd ?? resolveForcedChildCwd(params, ctx.cwd);

	return runDiscardingOnFailure(worktree, () =>
		finishCoordinatedLaunch(params, ctx, options, {
			prepared,
			forcedCwd,
			worktree,
			worktreeFallback: fallback,
		}),
	);
}

interface PlacedLaunch {
	prepared: PreparedSubagentLaunch;
	forcedCwd: string | undefined;
	worktree: LaunchedChildWorktree | undefined;
	worktreeFallback: WorktreeFallback | undefined;
}

async function finishCoordinatedLaunch(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: CoordinationOptions,
	placed: PlacedLaunch,
) {
	const { prepared, forcedCwd, worktree, worktreeFallback } = placed;
	const sessionMode = resolveEffectiveSessionMode(prepared.agentDefs);
	const noSession = resolveSubagentNoSession(prepared.agentDefs);
	const childCwd = forcedCwd ?? prepared.runtimePaths.targetCwdForSession;

	// WARNING: before seeding: a refused launch must leave no copied transcript behind.
	await keepFolderWorktreeForContinuedChild({
		name: params.name,
		cwd: childCwd,
		parentClosePolicy: resolveSubagentParentClosePolicy(prepared.agentDefs),
	});

	const { seedMode, boundarySystemPrompt } = seedPreparedSubagentSession(prepared, params, ctx, noSession, childCwd);

	const agentEnv = parseEnvString(prepared.agentDefs?.env);

	const herdrPlacementPolicy = resolveHerdrPlacement(options.mode, agentEnv);
	const placement = herdrPlacementPolicy ? { herdrPlacementPolicy } : undefined;

	const launchMetadata = buildPersistedSubagentLaunchMetadata(
		prepared,
		params,
		options.mode,
		sessionMode,
		boundarySystemPrompt,
		prepared.identityInSystemPrompt ? prepared.identity : undefined,
		placement,
		worktree?.metadata,
	);

	if (options.verifierRun) launchMetadata.verifierRun = options.verifierRun;

	persistLaunchMetadata(prepared, seedMode, launchMetadata);

	const { provisionedWorktree } = options;

	const envVars = freshLaunchEnv(prepared, params, {
		sessionMode,
		verifierAttempt: launchMetadata.verifierRun !== undefined,
		appendSystemPrompt: launchedAppendSystemPrompt(launchMetadata),
		worktree: provisionedWorktree
			? provisionedOwnWorktree(provisionedWorktree)
			: (worktree?.metadata ?? noOwnWorktree()),
		folderWorktree: childFolderWorktree(worktree?.metadata ?? provisionedWorktree, childCwd),
	});

	const skillLaunchArgs = await placedSkillLaunchArgs(prepared, (worktree ?? provisionedWorktree) !== undefined);

	const launchEntryCount = existsSync(prepared.subagentSessionFile) ? getEntryCount(prepared.subagentSessionFile) : 0;

	const launch: CoordinatedSubagentLaunch = {
		prepared,
		forcedCwd,
		childCwd,
		sessionMode,
		noSession,
		directTask: seedMode === "fork",
		launchMetadata,
		envVars,
		skillLaunchArgs,
		launchEntryCount,
		worktree,
		worktreeFallback,
	};

	return launch;
}
