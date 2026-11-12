import { existsSync } from "node:fs";
import { getMuxBackend, resolveHerdrPlacementPolicy, resolveZellijPlacementPolicy } from "../mux.ts";
import { ChildSessionStorage } from "../session/child-session-storage.ts";
import { getEntryCount } from "../session/session.ts";
import { writeVerifierAttemptSidecar } from "../session/verifier-attempt-sidecar.ts";
import {
	type PersistedSubagentLaunchMetadata,
	type PersistedVerifierRunLaunchMetadata,
	type ResumeMode,
	resolveEffectiveSessionMode,
	type SubagentSessionMode,
} from "../session/session-files.ts";
import type { SubagentParamsInput, WorktreeFallback } from "../types.ts";
import { buildAppendSystemInheritancePlan } from "./append-system.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { parseEnvString } from "./env.ts";
import { buildPersistedSubagentLaunchMetadata } from "./launch-metadata.ts";
import { freezeLaunchBlueprint, type LaunchRuntimeOverrides, resolveForcedChildCwd } from "./launch-overrides.ts";
import { PI_SUBAGENT_TREE_DIR } from "../runtime/tree-membership.ts";
import { resolveSubagentNoSession } from "./policy.ts";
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
	type LaunchedChildWorktree,
	prepareChildWorktree,
	type ProvisionedChildWorktree,
	provisionedChildWorktreeEnv,
	runDiscardingOnFailure,
} from "./worktree-launch.ts";

/** How a launch is coordinated. */
interface CoordinationOptions {
	mode: ResumeMode;
	systemPrompt?: string;
	/** The worktree the caller makes for this child (a verified fan-out attempt, placed with `forcedCwd`); none is created here. */
	provisionedWorktree?: ProvisionedChildWorktree;
	/** The verified run this child is an attempt of; persisted so resume refuses the session. */
	verifierRun?: PersistedVerifierRunLaunchMetadata;
}

interface CoordinatedSystemPrompt {
	flag: "--system-prompt" | "--append-system-prompt";
	text: string;
}

export interface CoordinatedSubagentLaunch {
	prepared: PreparedSubagentLaunch;
	/** Internal runtime-only overrides (forcedCwd/launchEnv) carried by this launch. */
	runtimeOverrides: LaunchRuntimeOverrides;
	/** Resolved forced child cwd; undefined when the child runs in the blueprint cwd. */
	forcedCwd: string | undefined;
	sessionMode: SubagentSessionMode;
	noSession: boolean;
	directTask: boolean;
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null;
	boundarySystemPrompt: boolean;
	systemPrompt?: CoordinatedSystemPrompt;
	launchMetadata: PersistedSubagentLaunchMetadata;
	envVars: Record<string, string>;
	/** Skill args for the child command; a worktree child gets the skills discovered at its source cwd. */
	skillLaunchArgs: string[];
	launchEntryCount: number;
	/** The child worktree the child runs in; undefined when it runs in its source cwd. */
	worktree: LaunchedChildWorktree | undefined;
	/** Set when the launch tried a child worktree and runs in its source cwd instead. */
	worktreeFallback: WorktreeFallback | undefined;
}

/** Internal runtime-only overrides carried by trusted internal launches. */
function resolveRuntimeOverrides(params: SubagentParamsInput): LaunchRuntimeOverrides {
	const runtimeOverrides: LaunchRuntimeOverrides = {};

	if (params.forcedCwd) runtimeOverrides.forcedCwd = params.forcedCwd;

	if (params.launchEnv) runtimeOverrides.launchEnv = params.launchEnv;

	return runtimeOverrides;
}

/** Herdr placement is resolved for interactive launches inside a Herdr TUI pane or a herdr-core terminal. */
function resolveHerdrPlacement(mode: ResumeMode, agentEnv: Record<string, string>) {
	// A background launch needs no placement, so it never probes a multiplexer.
	if (mode !== "interactive") return undefined;
	const backend = getMuxBackend();

	if (backend !== "herdr" && backend !== "herdr-core") return undefined;

	return resolveHerdrPlacementPolicy(agentEnv.PI_SUBAGENT_HERDR_PLACEMENT ?? process.env.PI_SUBAGENT_HERDR_PLACEMENT);
}

/** Zellij placement is resolved for interactive launches spawned by a Zellij pane. */
function resolveZellijPlacement(mode: ResumeMode, agentEnv: Record<string, string>) {
	if (mode !== "interactive" || !process.env.ZELLIJ_PANE_ID) return undefined;

	return resolveZellijPlacementPolicy(
		agentEnv.PI_SUBAGENT_ZELLIJ_PLACEMENT ?? process.env.PI_SUBAGENT_ZELLIJ_PLACEMENT,
	);
}

function buildPlacementMetadata(
	herdrPlacementPolicy: ReturnType<typeof resolveHerdrPlacement>,
	zellijPlacementPolicy: ReturnType<typeof resolveZellijPlacement>,
	prepared: PreparedSubagentLaunch,
	ctx: SubagentLaunchContext,
): Pick<PersistedSubagentLaunchMetadata, "herdrPlacementPolicy" | "zellijPlacementPolicy" | "zellijPlacementGroupKey"> {
	const placement: Pick<
		PersistedSubagentLaunchMetadata,
		"herdrPlacementPolicy" | "zellijPlacementPolicy" | "zellijPlacementGroupKey"
	> = {};

	if (herdrPlacementPolicy) placement.herdrPlacementPolicy = herdrPlacementPolicy;

	if (zellijPlacementPolicy) {
		placement.zellijPlacementPolicy = zellijPlacementPolicy;
		placement.zellijPlacementGroupKey = prepared.sessionFile ?? `session:${ctx.sessionManager.getSessionId()}`;
	}

	return placement;
}

/** Write the persisted launch decision into the child session once it can receive it. */
async function persistLaunchMetadata(
	prepared: PreparedSubagentLaunch,
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null,
	launchMetadata: PersistedSubagentLaunchMetadata,
): Promise<void> {
	const storage = new ChildSessionStorage(prepared.subagentSessionFile);

	if (existsSync(prepared.subagentSessionFile)) {
		if (seedMode === "fork") storage.writeModelState(launchMetadata);
		await storage.writeLaunchMetadataWhenReady(launchMetadata, 0);
	}
}

/** The child session env: base launch vars plus system-prompt inheritance and session wiring. */
function applyChildSessionEnv(
	prepared: PreparedSubagentLaunch,
	params: SubagentParamsInput,
	launchMetadata: PersistedSubagentLaunchMetadata,
	worktreeEnv: Record<string, string>,
): Record<string, string> {
	const envVars = getBaseSubagentEnvVars(prepared, params, resolveEffectiveSessionMode);

	const appendSystemPlan = buildAppendSystemInheritancePlan({
		inheritAppendSystem: launchMetadata.inheritAppendSystem === true,
		systemPromptMode: launchMetadata.systemPromptMode,
		systemPrompt: launchMetadata.systemPrompt,
		boundarySystemPrompt: launchMetadata.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
	});

	Object.assign(envVars, appendSystemPlan.env);
	envVars.PI_SUBAGENT_AUTO_EXIT = prepared.agentDefs?.autoExit ? "1" : "";
	envVars.PI_SUBAGENT_SESSION = prepared.subagentSessionFile;

	// ADR 0006: a verifier attempt never appears in the tree directory (its own runtime also checks its marker).
	if (launchMetadata.verifierRun) envVars[PI_SUBAGENT_TREE_DIR] = "";
	// Last, so frontmatter env and launchEnv cannot replace the worktree contract.
	Object.assign(envVars, worktreeEnv);

	return envVars;
}

export async function coordinateSubagentLaunch(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options: CoordinationOptions,
): Promise<CoordinatedSubagentLaunch> {
	const runtimeOverrides = resolveRuntimeOverrides(params);
	const prepared = await prepareSubagentLaunch(params, ctx, options.mode);
	// The launch plan above was resolved against the SOURCE cwd (ctx.cwd), not
	// the forced cwd: definitions, capabilities, and skill text embed the source
	// workspace. Freeze it, then apply runtime-only overrides on top.
	freezeLaunchBlueprint(prepared);
	// A child worktree is the forced cwd of its child: blueprint first, worktree second, then the seeded header.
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

/** The launch decisions made before seeding: the frozen blueprint and where the child runs. */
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
): Promise<CoordinatedSubagentLaunch> {
	const { prepared, runtimeOverrides, forcedCwd, worktree, worktreeFallback } = placed;
	const sessionMode = resolveEffectiveSessionMode(params, prepared.agentDefs);
	const noSession = resolveSubagentNoSession(prepared.agentDefs);
	const noSessionSeedMode = noSession ? getNoSessionSeedMode(sessionMode) : null;
	const directTask = sessionMode === "fork" || noSessionSeedMode === "fork";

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

	const placement = buildPlacementMetadata(
		resolveHerdrPlacement(options.mode, agentEnv),
		resolveZellijPlacement(options.mode, agentEnv),
		prepared,
		ctx,
	);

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
		// The launch metadata below is persisted only when the session file exists (not for standalone); the sidecar always is.
		writeVerifierAttemptSidecar(prepared.subagentSessionFile, options.verifierRun);
	}

	await persistLaunchMetadata(prepared, seedMode, launchMetadata);

	const { provisionedWorktree } = options;

	const worktreeEnv = provisionedWorktree
		? provisionedChildWorktreeEnv(provisionedWorktree)
		: childWorktreeEnv(worktree);

	const envVars = applyChildSessionEnv(prepared, params, launchMetadata, worktreeEnv);
	const skillLaunchArgs = await childSkillLaunchArgs(worktree ?? provisionedWorktree, prepared, options.mode, ctx.cwd);

	const launchEntryCount = existsSync(prepared.subagentSessionFile) ? getEntryCount(prepared.subagentSessionFile) : 0;

	return {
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
}

function getCoordinatedSystemPrompt(prepared: PreparedSubagentLaunch): CoordinatedSystemPrompt | undefined {
	if (!prepared.identityInSystemPrompt || !prepared.identity) return undefined;

	if (prepared.agentDefs?.systemPromptMode === "append" && prepared.agentDefs.inheritAppendSystem) {
		return undefined;
	}

	return {
		flag: prepared.agentDefs?.systemPromptMode === "replace" ? "--system-prompt" : "--append-system-prompt",
		text: prepared.identity,
	};
}
