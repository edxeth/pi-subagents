import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";

export const ORCHESTRATOR_SESSION_CUSTOM_TYPE = "pi-subagents:orchestrator";

const ORCHESTRATOR_SESSION_STATE_VERSION = 1;

interface OrchestratorSessionState {
	enabled: boolean;
	activeTools?: string[];
}

interface PersistedOrchestratorSessionState extends OrchestratorSessionState {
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

function parseState(entry: SessionEntry) {
	if (entry.type !== "custom" || entry.customType !== ORCHESTRATOR_SESSION_CUSTOM_TYPE) return undefined;

	if (!Value.Check(PERSISTED_STATE_SCHEMA, entry.data)) return undefined;

	const state: OrchestratorSessionState = { enabled: entry.data.enabled };
	const rawTools = entry.data.activeTools;

	if (Value.Check(TOOL_LIST_SCHEMA, rawTools)) {
		const names = new Set<string>();

		for (const name of rawTools) {
			if (Value.Check(TOOL_NAME_SCHEMA, name)) names.add(name);
		}

		state.activeTools = [...names];
	}

	return state satisfies OrchestratorSessionState | undefined;
}

export function buildOrchestratorSessionState(enabled: boolean, activeTools?: readonly string[]) {
	const state: PersistedOrchestratorSessionState = { version: ORCHESTRATOR_SESSION_STATE_VERSION, enabled };

	if (activeTools) state.activeTools = [...new Set(activeTools)];

	return state satisfies PersistedOrchestratorSessionState;
}

export function appendOrchestratorSessionState(
	sessionManager: SessionEntryWriter,
	enabled: boolean,
	activeTools?: readonly string[],
) {
	return sessionManager.appendCustomEntry(
		ORCHESTRATOR_SESSION_CUSTOM_TYPE,
		buildOrchestratorSessionState(enabled, activeTools),
	);
}

export function readOrchestratorSessionState(branch: readonly SessionEntry[]) {
	let latest: OrchestratorSessionState | undefined;

	for (const entry of branch) {
		const state = parseState(entry);

		if (state) latest = state;
	}

	return latest satisfies OrchestratorSessionState | undefined;
}
