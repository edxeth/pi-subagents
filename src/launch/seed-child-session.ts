import {
	type ChildSessionSeedOptions,
	resolveTaskSessionMode,
	seedSubagentSessionFile,
	type SubagentSessionMode,
	writeChildContextBoundaryEntry,
	writeSubagentExtensionEntry,
} from "../session/session-files.ts";
import type { SubagentParamsInput } from "../types.ts";
import {
	buildChildContextBoundary,
	type ChildContextBoundaryOptions,
	isChildContextBoundaryDisabled,
} from "./context-boundary.ts";
import { isPreparedChildSpawningAllowed, type PreparedSubagentLaunch, type SubagentLaunchContext } from "./prep.ts";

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
	seedSubagentSessionFile(seedMode, prepared.sessionFile, prepared.subagentSessionFile, childCwd, seedOptions);

	if (boundarySystemPrompt) {
		const boundaryOptions = buildBoundaryOptions(prepared, params);

		writeChildContextBoundaryEntry(
			prepared.subagentSessionFile,
			boundaryOptions,
			buildChildContextBoundary(boundaryOptions),
		);
	}
}

export function seedPreparedSubagentSession(
	prepared: PreparedSubagentLaunch,
	params: Pick<SubagentParamsInput, "name">,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
	noSession: boolean,
	childCwd: string,
) {
	const taskMode = resolveTaskSessionMode(prepared.agentDefs, noSession);
	const seedMode = taskMode === "standalone" ? null : taskMode;
	const boundarySystemPrompt = shouldWriteChildContextBoundary(seedMode);

	if (seedMode) writeSeededChildSession(prepared, params, ctx, seedMode, boundarySystemPrompt, childCwd);

	writeSubagentExtensionEntry(prepared.subagentSessionFile, prepared.effectiveExtensions);

	return { seedMode, boundarySystemPrompt } satisfies SeededSubagentSession;
}
