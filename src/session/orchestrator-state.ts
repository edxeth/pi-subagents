import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

/** Custom session-entry type used for orchestrator mode state. */
export const ORCHESTRATOR_SESSION_CUSTOM_TYPE = "pi-subagents:orchestrator";

const ORCHESTRATOR_SESSION_STATE_VERSION = 1;

/** Current orchestrator state read from a session branch. */
export interface OrchestratorSessionState {
	enabled: boolean;
	activeTools?: string[];
}

/** Serialized session state written as a versioned custom entry. */
export interface PersistedOrchestratorSessionState extends OrchestratorSessionState {
	version: 1;
}

type SessionEntryWriter = Pick<SessionManager, "appendCustomEntry">;

const PERSISTED_STATE_SCHEMA = Type.Object({
	version: Type.Literal(ORCHESTRATOR_SESSION_STATE_VERSION),
	enabled: Type.Boolean(),
	activeTools: Type.Optional(Type.Unknown()),
});

const TOOL_LIST_SCHEMA = Type.Array(Type.Unknown());

const TOOL_NAME_SCHEMA = Type.String();

function parseState(entry: SessionEntry): OrchestratorSessionState | undefined {
	if (entry.type !== "custom" || entry.customType !== ORCHESTRATOR_SESSION_CUSTOM_TYPE) return undefined;

	if (!Value.Check(PERSISTED_STATE_SCHEMA, entry.data)) return undefined;

	const state: OrchestratorSessionState = { enabled: entry.data.enabled };
	const rawTools = entry.data.activeTools;

	// Only strings count as tool names; any other element is ignored, and a non-array list is no list.
	if (Value.Check(TOOL_LIST_SCHEMA, rawTools)) {
		const names = new Set<string>();

		for (const name of rawTools) {
			if (Value.Check(TOOL_NAME_SCHEMA, name)) names.add(name);
		}

		state.activeTools = [...names];
	}

	return state;
}

/** Build the versioned state payload stored in a session entry. */
export function buildOrchestratorSessionState(
	enabled: boolean,
	activeTools?: readonly string[],
): PersistedOrchestratorSessionState {
	const state: PersistedOrchestratorSessionState = { version: ORCHESTRATOR_SESSION_STATE_VERSION, enabled };

	if (activeTools) state.activeTools = [...new Set(activeTools)];

	return state;
}

/** Append orchestrator state to a session manager. */
export function appendOrchestratorSessionState(
	sessionManager: SessionEntryWriter,
	enabled: boolean,
	activeTools?: readonly string[],
): string {
	return sessionManager.appendCustomEntry(
		ORCHESTRATOR_SESSION_CUSTOM_TYPE,
		buildOrchestratorSessionState(enabled, activeTools),
	);
}

/** Read the latest valid orchestrator state from a session branch. */
export function readOrchestratorSessionState(branch: readonly SessionEntry[]): OrchestratorSessionState | undefined {
	let latest: OrchestratorSessionState | undefined;

	for (const entry of branch) {
		const state = parseState(entry);

		if (state) latest = state;
	}

	return latest;
}
