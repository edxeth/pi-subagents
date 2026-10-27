import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "./session-json.ts";

/**
 * The direct children a session's transcript records (ADR 0006, "Trust
 * boundary": membership comes from the receiver's own facts, never from a
 * letter). Every launch or resume leaves a `subagent` or `subagent_resume`
 * tool result whose details the runtime writes (`getChildMessagingRecord` in
 * `src/runtime/running-registry.ts`): the child's id, handle, inbox and
 * agent (which the receiver's `message-from` rule matches), and the inbox of
 * the session that started it; a batch lists them in `children`. A saved
 * session that is resumed, in a new process or after `/new`, rejoins its
 * tree from these records: the running and result caches do not survive its
 * shutdown.
 *
 * Only records whose `parentInbox` is the reading session's own inbox count.
 * A fork child's transcript starts with a copy of its parent's branch,
 * launches included; those siblings are not its children. A `no-session`
 * child has no resumable session file but does have an inbox, so it is
 * recorded by inbox. Records written before these fields existed name no
 * `parentInbox` and are not recovered.
 *
 * The main extension reads it (`src/tools/parent-messaging.ts`) for the family
 * it publishes in `message-family.ts`.
 */

export interface RecordedChild {
	id: string;
	name: string;
	/** The inbox the child sends from. */
	inbox: string;
	/** The agent file the child was launched from; undefined for a launch without one. */
	agent: string | undefined;
}

const LAUNCH_TOOLS: ReadonlySet<string> = new Set([SUBAGENT_TOOL_NAME, SUBAGENT_RESUME_TOOL_NAME]);

/** One child's details, when the session with this inbox started it. */
function childOf(details: JsonValue | undefined, ownInbox: string): RecordedChild | undefined {
	if (!isJsonObject(details) || readJsonString(details.parentInbox) !== ownInbox) return undefined;
	const id = readJsonString(details.id);
	const inbox = readJsonString(details.inbox);

	if (!id || !inbox) return undefined;

	return { id, name: readJsonString(details.name) ?? id, inbox, agent: readJsonString(details.agent) };
}

/** A single launch's details, or each child of a batch. */
function childrenOf(details: JsonValue | undefined, ownInbox: string): RecordedChild[] {
	const batch = isJsonObject(details) && Array.isArray(details.children) ? details.children : [details];

	return batch.flatMap((item) => childOf(item, ownInbox) ?? []);
}

/**
 * The children the session whose inbox is `ownInbox` launched or resumed, oldest
 * first; a child resumed again appears once per record.
 */
export function recordedChildren(entries: readonly SessionEntry[], ownInbox: string): RecordedChild[] {
	const children: RecordedChild[] = [];

	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;

		if (!LAUNCH_TOOLS.has(entry.message.toolName)) continue;
		// Pi types tool details as its own JSON type; read them through this package's parser.
		children.push(...childrenOf(parseJson(JSON.stringify(entry.message.details ?? null)), ownInbox));
	}

	return children;
}
