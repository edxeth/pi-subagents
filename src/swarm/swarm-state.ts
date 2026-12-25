import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { SwarmPaths } from "./swarm-board.ts";
import { SWARM_ENTRY_TYPE } from "../session/swarm-entry-types.ts";

const SWARM_STATE_VERSION = 1;

const SWARM_ON_SCHEMA = Type.Object({
	version: Type.Literal(SWARM_STATE_VERSION),
	active: Type.Literal(true),
	sessionId: Type.String(),
	boardFile: Type.String(),
	resultsFolder: Type.String(),
});

const SWARM_OFF_SCHEMA = Type.Object({
	version: Type.Literal(SWARM_STATE_VERSION),
	active: Type.Literal(false),
});

export function swarmOnState(paths: SwarmPaths, sessionId: string) {
	return {
		version: SWARM_STATE_VERSION,
		active: true,
		sessionId,
		boardFile: paths.boardFile,
		resultsFolder: paths.resultsFolder,
	} as const;
}

export function swarmOffState() {
	return { version: SWARM_STATE_VERSION, active: false } as const;
}

function readSwarmState(entry: SessionEntry) {
	if (entry.type !== "custom" || entry.customType !== SWARM_ENTRY_TYPE.state) return undefined;

	if (Value.Check(SWARM_OFF_SCHEMA, entry.data)) return { active: false } as const;

	if (!Value.Check(SWARM_ON_SCHEMA, entry.data)) return undefined;
	const { sessionId, boardFile, resultsFolder } = entry.data;

	return { active: true, sessionId, paths: { boardFile, resultsFolder } } as const;
}

export function isSwarmStart(entry: SessionEntry) {
	return readSwarmState(entry)?.active === true;
}

export function readSwarmOnBranch(branch: readonly SessionEntry[], sessionId: string) {
	let paths: SwarmPaths | undefined;

	for (const entry of branch) {
		const state = readSwarmState(entry);

		// WARNING: /fork and /clone copy these entries under a new session id; a copied on-state names the original session's board.
		if (!state || (state.active && state.sessionId !== sessionId)) continue;
		paths = state.active ? state.paths : undefined;
	}

	return paths satisfies SwarmPaths | undefined;
}
