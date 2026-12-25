import { type ChildSessionSeedOptions, ChildSessionStorage } from "../session/child-session-storage.ts";
import type { SubagentSessionMode } from "../session/session-files.ts";
import type { SubagentParamsInput } from "../types.ts";
import {
	buildChildContextBoundary,
	type ChildContextBoundaryOptions,
	isChildContextBoundaryDisabled,
} from "./context-boundary.ts";
import { isPreparedChildSpawningAllowed, type PreparedSubagentLaunch, type SubagentLaunchContext } from "./prep.ts";

export function getNoSessionSeedMode(sessionMode: SubagentSessionMode) {
	if (sessionMode === "standalone") return null;

	return "fork";
}

function getChildSeedMode(sessionMode: SubagentSessionMode, noSession: boolean) {
	if (noSession) return getNoSessionSeedMode(sessionMode);

	return sessionMode === "standalone" ? null : sessionMode;
}

function shouldWriteChildContextBoundary(seedMode: Exclude<SubagentSessionMode, "standalone"> | null) {
	return seedMode === "fork" && !isChildContextBoundaryDisabled();
}

interface SeededSubagentSession {
	seedMode: Exclude<SubagentSessionMode, "standalone"> | null;
	boundarySystemPrompt: boolean;
}

function buildBoundaryOptions(prepared: PreparedSubagentLaunch, params: Pick<SubagentParamsInput, "name">) {
	const { spawnableAgents, childBudget, effectiveWidth } = prepared.spawnPolicy;

	return {
		name: params.name,
		spawningAllowed: isPreparedChildSpawningAllowed(prepared),
		spawnableAgents,
		spawnBudget: childBudget,
		spawnWidth: effectiveWidth,
	} satisfies ChildContextBoundaryOptions;
}

function writeSeededChildSession(
	prepared: PreparedSubagentLaunch,
	params: Pick<SubagentParamsInput, "name">,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
	storage: ChildSessionStorage,
	seedMode: Exclude<SubagentSessionMode, "standalone">,
	boundarySystemPrompt: boolean,
	childCwd: string,
) {
	if (!prepared.sessionFile) {
		throw new Error(
			`Cannot launch ${seedMode} subagent: no parent session file. ` +
				`Use session-mode: standalone in the agent frontmatter, ` +
				`or start pi with a persistent session (--session or --session-dir).`,
		);
	}

	const seedOptions: ChildSessionSeedOptions = { activeLeafId: ctx.sessionManager.getLeafId?.() };

	if (prepared.sessionTitle) seedOptions.sessionName = prepared.sessionTitle;
	storage.seed(seedMode, prepared.sessionFile, childCwd, seedOptions);

	if (boundarySystemPrompt) {
		const boundaryOptions = buildBoundaryOptions(prepared, params);

		storage.writeBoundary(boundaryOptions, buildChildContextBoundary(boundaryOptions));
	}
}

export function seedPreparedSubagentSession(
	prepared: PreparedSubagentLaunch,
	params: Pick<SubagentParamsInput, "name">,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
	sessionMode: SubagentSessionMode,
	noSession: boolean,
	childCwd: string,
) {
	const seedMode = getChildSeedMode(sessionMode, noSession);
	const boundarySystemPrompt = shouldWriteChildContextBoundary(seedMode);
	const storage = new ChildSessionStorage(prepared.subagentSessionFile);

	if (seedMode) writeSeededChildSession(prepared, params, ctx, storage, seedMode, boundarySystemPrompt, childCwd);

	storage.writeExtensionEntry(prepared.effectiveExtensions);

	return { seedMode, boundarySystemPrompt } satisfies SeededSubagentSession;
}
