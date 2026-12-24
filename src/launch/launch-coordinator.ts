import { existsSync } from "node:fs";
import { isMuxAvailable, resolveHerdrPlacementPolicy } from "../mux.ts";
import { ChildSessionStorage } from "../session/child-session-storage.ts";
import { getEntryCount } from "../session/session.ts";
import { writeVerifierAttemptSidecar } from "../vf/run/verifier-attempt-sidecar.ts";
import {
	type PersistedSubagentLaunchMetadata,
	type PersistedVerifierRunLaunchMetadata,
	type ResumeMode,
	resolveEffectiveSessionMode,
	type SubagentSessionMode,
} from "../session/session-files.ts";
import type { SubagentParamsInput, WorktreeFallback } from "../types.ts";
import { buildAppendSystemPromptEnv } from "./append-system.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { parseEnvString } from "./process/env.ts";
import { buildPersistedSubagentLaunchMetadata } from "./launch-metadata.ts";
import { freezeLaunchBlueprint, type LaunchRuntimeOverrides, resolveForcedChildCwd } from "./launch-overrides.ts";
import { PI_SUBAGENT_TREE_DIR } from "../messaging/tree/tree-membership.ts";
import { newRunUsageFile, PI_SUBAGENT_RUN_USAGE_FILE } from "../session/run-usage.ts";
import { resolveSubagentNoSession, resolveSubagentParentClosePolicy } from "./policy.ts";
import {
	getBaseSubagentEnvVars,
	type PreparedSubagentLaunch,
	prepareSubagentLaunch,
	type SubagentLaunchContext,
} from "./prep.ts";
import { getNoSessionSeedMode, seedPreparedSubagentSession } from "./seed-child-session.ts";
import {
	childSkillLaunchArgs,
	childWorktreeEnv,
	folderWorktreeEnv,
	keepFolderWorktreeForContinuedChild,
	type LaunchedChildWorktree,
	prepareChildWorktree,
	type ProvisionedChildWorktree,
	provisionedChildWorktreeEnv,
	runDiscardingOnFailure,
} from "../worktree/lifecycle/worktree-launch.ts";

interface CoordinationOptions {
	mode: ResumeMode;
	systemPrompt?: string;
	provisionedWorktree?: ProvisionedChildWorktree;
	verifierRun?: PersistedVerifierRunLaunchMetadata;
}

interface CoordinatedSystemPrompt {
	flag: "--system-prompt" | "--append-system-prompt";
	text: string;
}

export interface CoordinatedSubagentLaunch {
	prepared: PreparedSubagentLaunch;
	runtimeOverrides: LaunchRuntimeOverrides;
	forcedCwd: string | undefined;
	sessionMode: SubagentSessionMode;
	noSession: boolean;
	directTask: boolean;
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null;
	boundarySystemPrompt: boolean;
	systemPrompt?: CoordinatedSystemPrompt;
	launchMetadata: PersistedSubagentLaunchMetadata;
	envVars: Record<string, string>;
	skillLaunchArgs: string[];
	launchEntryCount: number;
	worktree: LaunchedChildWorktree | undefined;
	worktreeFallback: WorktreeFallback | undefined;
}

function resolveRuntimeOverrides(params: SubagentParamsInput) {
	const runtimeOverrides: LaunchRuntimeOverrides = {};

	if (params.forcedCwd) runtimeOverrides.forcedCwd = params.forcedCwd;

	if (params.launchEnv) runtimeOverrides.launchEnv = params.launchEnv;

	return runtimeOverrides;
}

function resolveHerdrPlacement(mode: ResumeMode, agentEnv: Record<string, string>) {
	if (mode !== "interactive" || !isMuxAvailable()) return undefined;

	return resolveHerdrPlacementPolicy(agentEnv.PI_SUBAGENT_HERDR_PLACEMENT ?? process.env.PI_SUBAGENT_HERDR_PLACEMENT);
}

async function persistLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null,
	launchMetadata: PersistedSubagentLaunchMetadata,
) {
	const storage = new ChildSessionStorage(prepared.subagentSessionFile);

	if (existsSync(prepared.subagentSessionFile)) {
		if (seedMode === "fork") storage.writeModelState(launchMetadata);
		await storage.writeLaunchMetadataWhenReady(launchMetadata, 0);
	}
}

function applyChildSessionEnv(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	launchMetadata: PersistedSubagentLaunchMetadata,
	worktreeEnv: Record<string, string>,
) {
	const envVars = getBaseSubagentEnvVars(prepared, params, resolveEffectiveSessionMode);

	Object.assign(
		envVars,
		buildAppendSystemPromptEnv({
			inheritAppendSystem: launchMetadata.inheritAppendSystem === true,
			systemPromptMode: launchMetadata.systemPromptMode,
			systemPrompt: launchMetadata.systemPrompt,
			boundarySystemPrompt: launchMetadata.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
		}),
	);
	envVars.PI_SUBAGENT_AUTO_EXIT = prepared.agentDefs?.autoExit ? "1" : "";
	envVars.PI_SUBAGENT_SESSION = prepared.subagentSessionFile;
	// WARNING: always set, also blank: a child that spawns passes its own report file down otherwise.
	envVars[PI_SUBAGENT_RUN_USAGE_FILE] = launchMetadata.verifierRun ? "" : newRunUsageFile(prepared.subagentSessionFile);

	if (launchMetadata.verifierRun) envVars[PI_SUBAGENT_TREE_DIR] = "";
	Object.assign(envVars, worktreeEnv);

	return envVars;
}

export async function coordinateSubagentLaunch(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: CoordinationOptions,
) {
	const runtimeOverrides = resolveRuntimeOverrides(params);
	const prepared = await prepareSubagentLaunch(params, ctx, options.mode);
	freezeLaunchBlueprint(prepared);
	const { worktree, fallback } = await prepareChildWorktree(params, prepared, ctx);
	const forcedCwd = worktree?.childCwd ?? resolveForcedChildCwd(runtimeOverrides, ctx.cwd);

	return runDiscardingOnFailure(worktree, () =>
		finishCoordinatedLaunch(params, ctx, options, {
			prepared,
			runtimeOverrides,
			forcedCwd,
			worktree,
			worktreeFallback: fallback,
		}),
	);
}

interface PlacedLaunch {
	prepared: PreparedSubagentLaunch;
	runtimeOverrides: LaunchRuntimeOverrides;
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
	const { prepared, runtimeOverrides, forcedCwd, worktree, worktreeFallback } = placed;
	const sessionMode = resolveEffectiveSessionMode(params, prepared.agentDefs);
	const noSession = resolveSubagentNoSession(prepared.agentDefs);
	const noSessionSeedMode = noSession ? getNoSessionSeedMode(sessionMode) : null;
	const directTask = sessionMode === "fork" || noSessionSeedMode === "fork";
	const childCwd = forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? ctx.cwd;

	// WARNING: before seeding: a refused launch must leave no copied transcript behind.
	await keepFolderWorktreeForContinuedChild({
		name: params.name,
		cwd: childCwd,
		parentClosePolicy: resolveSubagentParentClosePolicy(prepared.agentDefs),
	});

	const { seedMode, boundarySystemPrompt } = seedPreparedSubagentSession(
		prepared,
		params,
		ctx,
		sessionMode,
		noSession,
		forcedCwd,
	);

	const systemPrompt = getCoordinatedSystemPrompt(prepared);
	const agentEnv = parseEnvString(prepared.agentDefs?.env);

	const herdrPlacementPolicy = resolveHerdrPlacement(options.mode, agentEnv);
	const placement = herdrPlacementPolicy ? { herdrPlacementPolicy } : undefined;

	const launchMetadata = buildPersistedSubagentLaunchMetadata(
		prepared,
		params,
		options.mode,
		sessionMode,
		boundarySystemPrompt,
		systemPrompt?.text ?? (prepared.identityInSystemPrompt ? prepared.identity : options.systemPrompt),
		placement,
		worktree?.metadata,
	);

	if (options.verifierRun) {
		launchMetadata.verifierRun = options.verifierRun;
		writeVerifierAttemptSidecar(prepared.subagentSessionFile, options.verifierRun);
	}

	await persistLaunchMetadata(prepared, seedMode, launchMetadata);

	const { provisionedWorktree } = options;

	const worktreeEnv = {
		...(provisionedWorktree ? provisionedChildWorktreeEnv(provisionedWorktree) : childWorktreeEnv(worktree)),
		...folderWorktreeEnv(worktree?.metadata ?? provisionedWorktree, childCwd),
	};

	const envVars = applyChildSessionEnv(prepared, params, launchMetadata, worktreeEnv);
	const skillLaunchArgs = await childSkillLaunchArgs(worktree ?? provisionedWorktree, prepared, options.mode, ctx.cwd);

	const launchEntryCount = existsSync(prepared.subagentSessionFile) ? getEntryCount(prepared.subagentSessionFile) : 0;

	const launch: CoordinatedSubagentLaunch = {
		prepared,
		runtimeOverrides,
		forcedCwd,
		sessionMode,
		noSession,
		directTask,
		seedMode,
		boundarySystemPrompt,
		systemPrompt,
		launchMetadata,
		envVars,
		skillLaunchArgs,
		launchEntryCount,
		worktree,
		worktreeFallback,
	};

	return launch;
}

function getCoordinatedSystemPrompt(prepared: PreparedSubagentLaunch) {
	if (!prepared.identityInSystemPrompt || !prepared.identity) return undefined;

	if (prepared.agentDefs?.systemPromptMode === "append" && prepared.agentDefs.inheritAppendSystem) {
		return undefined;
	}

	return {
		flag: prepared.agentDefs?.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt",
		text: prepared.identity,
	} satisfies CoordinatedSystemPrompt;
}
