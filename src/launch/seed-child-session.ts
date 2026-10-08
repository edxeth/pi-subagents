import { type ChildSessionSeedOptions, ChildSessionStorage } from "../session/child-session-storage.ts";
import { type ChildContextBoundaryOptions } from "./context-boundary.ts";
import type { SubagentSessionMode } from "../session/session-files.ts";
import type { SubagentParamsInput } from "../types.ts";
import { buildChildContextBoundary, isChildContextBoundaryDisabled } from "./context-boundary.ts";
import type { PreparedSubagentLaunch, SubagentLaunchContext } from "./prep.ts";

export function getNoSessionSeedMode(
	sessionMode: SubagentSessionMode,
): Exclude<SubagentSessionMode, "standalone"> | null {
	if (sessionMode === "standalone") return null;

	return "fork";
}

function getChildSeedMode(
	sessionMode: SubagentSessionMode,
	noSession: boolean,
): Exclude<SubagentSessionMode, "standalone"> | null {
	if (noSession) return getNoSessionSeedMode(sessionMode);

	return sessionMode === "standalone" ? null : sessionMode;
}

function shouldWriteChildContextBoundary(seedMode: Exclude<SubagentSessionMode, "standalone"> | null): boolean {
	return seedMode === "fork" && !isChildContextBoundaryDisabled();
}

export interface SeededSubagentSession {
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null;
	boundarySystemPrompt: boolean;
}

/** Whether the child actually holds a spawn grant: launch policy numbers first, frontmatter otherwise. */
function childSpawningAllowed(prepared: PreparedSubagentLaunch): boolean {
	const spawnPolicy = prepared.spawnPolicy;

	return spawnPolicy ? spawnPolicy.childBudget !== null : !!prepared.agentDefs?.spawning;
}

/**
 * The spawn policy boundary numbers a child is told about: explicit spawnPolicy
 * numbers when the launch carries one, agent frontmatter otherwise.
 */
function buildBoundaryOptions(
	prepared: PreparedSubagentLaunch,
	params: Pick<SubagentParamsInput, "name">,
): ChildContextBoundaryOptions {
	const spawnPolicy = prepared.spawnPolicy;

	return {
		name: params.name,
		spawningAllowed: childSpawningAllowed(prepared),
		spawnableAgents: spawnPolicy?.spawnableAgents ?? [],
		spawnBudget: spawnPolicy?.childBudget ?? null,
		spawnWidth: spawnPolicy?.effectiveWidth ?? null,
	};
}

/**
 * The cwd recorded in the seeded session header. The header's cwd becomes the
 * child pi's project root when it continues the session, so a forced-cwd child
 * (verified fan-out candidates in their worktrees) must record where it
 * actually runs — not the blueprint cwd the launch was resolved against.
 */
function resolveSeedCwd(
	forcedCwd: string | undefined,
	prepared: PreparedSubagentLaunch,
	ctx: Pick<SubagentLaunchContext, "cwd">,
): string {
	return forcedCwd ?? prepared.runtimePaths.effectiveCwd ?? ctx.cwd;
}

function writeSeededChildSession(
	prepared: PreparedSubagentLaunch,
	params: Pick<SubagentParamsInput, "name">,
	ctx: Pick<SubagentLaunchContext, "cwd" | "sessionManager">,
	storage: ChildSessionStorage,
	seedMode: Exclude<SubagentSessionMode, "standalone">,
	boundarySystemPrompt: boolean,
	forcedCwd: string | undefined,
): void {
	if (!prepared.sessionFile) {
		throw new Error(
			`Cannot launch ${seedMode} subagent: no parent session file. ` +
				`Use session-mode: standalone in the agent frontmatter, ` +
				`or start pi with a persistent session (--session or --session-dir).`,
		);
	}

	const seedOptions: ChildSessionSeedOptions = { activeLeafId: ctx.sessionManager.getLeafId?.() };

	if (prepared.sessionTitle) seedOptions.sessionName = prepared.sessionTitle;
	storage.seed(seedMode, prepared.sessionFile, resolveSeedCwd(forcedCwd, prepared, ctx), seedOptions);

	if (boundarySystemPrompt) {
		const boundaryOptions = buildBoundaryOptions(prepared, params);

		storage.writeBoundary(boundaryOptions, buildChildContextBoundary(boundaryOptions));
	}
}

export function seedPreparedSubagentSession(
	prepared: PreparedSubagentLaunch,
	params: Pick<SubagentParamsInput, "name">,
	ctx: Pick<SubagentLaunchContext, "cwd" | "sessionManager">,
	sessionMode: SubagentSessionMode,
	noSession: boolean,
	forcedCwd?: string,
): SeededSubagentSession {
	const seedMode = getChildSeedMode(sessionMode, noSession);
	const boundarySystemPrompt = shouldWriteChildContextBoundary(seedMode);
	const storage = new ChildSessionStorage(prepared.subagentSessionFile);

	if (seedMode) writeSeededChildSession(prepared, params, ctx, storage, seedMode, boundarySystemPrompt, forcedCwd);

	storage.writeExtensionEntry(prepared.effectiveExtensions);

	return { seedMode, boundarySystemPrompt };
}
