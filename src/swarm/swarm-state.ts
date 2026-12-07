import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { SwarmPaths } from "./swarm-instructions.ts";

export const SWARM_STATE_ENTRY_TYPE = "pi-subagents:swarm";

const SWARM_STATE_VERSION = 1;

const SWARM_ON_SCHEMA = Type.Object({
	version: Type.Literal(SWARM_STATE_VERSION),
	active: Type.Literal(true),
	boardFile: Type.String(),
	resultsFolder: Type.String(),
});

const SWARM_OFF_SCHEMA = Type.Object({
	version: Type.Literal(SWARM_STATE_VERSION),
	active: Type.Literal(false),
});

export function swarmOnState(paths: SwarmPaths) {
	return {
		version: SWARM_STATE_VERSION,
		active: true,
		boardFile: paths.boardFile,
		resultsFolder: paths.resultsFolder,
	} as const;
}

export function swarmOffState() {
	return { version: SWARM_STATE_VERSION, active: false } as const;
}

function parseState(entry: SessionEntry) {
	if (entry.type !== "custom" || entry.customType !== SWARM_STATE_ENTRY_TYPE) return undefined;

	if (Value.Check(SWARM_OFF_SCHEMA, entry.data)) return { active: false } as const;

	if (!Value.Check(SWARM_ON_SCHEMA, entry.data)) return undefined;
	const { boardFile, resultsFolder } = entry.data;

	return { active: true, paths: { boardFile, resultsFolder } } as const;
}

export function readSwarmOnBranch(branch: readonly SessionEntry[]) {
	let paths: SwarmPaths | undefined;

	for (const entry of branch) {
		const state = parseState(entry);

		if (state) paths = state.active ? state.paths : undefined;
	}

	return paths satisfies SwarmPaths | undefined;
}
