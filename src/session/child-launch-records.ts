import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "./session-json.ts";

/**
 * The direct children a session's transcript records (ADR 0006, "Trust
 * boundary": membership comes from the receiver's own facts, never from a
 * letter). Every launch or resume leaves a `subagent` or `subagent_resume`
 * tool result whose details the runtime writes: the child's id, handle and
 * session file, or a `children` list for a batch. A saved session that is
 * resumed, in a new process or after `/new`, rejoins its tree from these
 * records: the running and result caches do not survive its shutdown.
 *
 * The main extension reads it (`src/tools/parent-messaging.ts`) for the family
 * it publishes in `message-family.ts`.
 */

export interface RecordedChild {
	id: string;
	name: string;
	sessionFile: string;
}

const LAUNCH_TOOLS: ReadonlySet<string> = new Set([SUBAGENT_TOOL_NAME, SUBAGENT_RESUME_TOOL_NAME]);

/** One child's details; a no-session child has no session file, so it has no inbox to send from. */
function childOf(details: JsonValue | undefined): RecordedChild | undefined {
	if (!isJsonObject(details)) return undefined;
	const id = readJsonString(details.id);
	const sessionFile = readJsonString(details.sessionFile);

	if (!id || !sessionFile) return undefined;

	return { id, name: readJsonString(details.name) ?? id, sessionFile };
}

/** A single launch's details, or each child of a batch. */
function childrenOf(details: JsonValue | undefined): RecordedChild[] {
	const batch = isJsonObject(details) && Array.isArray(details.children) ? details.children : [details];

	return batch.flatMap((item) => childOf(item) ?? []);
}

/** The children the session launched or resumed, oldest first; a child resumed again appears once per record. */
export function recordedChildren(entries: readonly SessionEntry[]): RecordedChild[] {
	const children: RecordedChild[] = [];

	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;

		if (!LAUNCH_TOOLS.has(entry.message.toolName)) continue;
		// Pi types tool details as its own JSON type; read them through this package's parser.
		children.push(...childrenOf(parseJson(JSON.stringify(entry.message.details ?? null))));
	}

	return children;
}
