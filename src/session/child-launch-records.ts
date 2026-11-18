import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_RESUME_TOOL_NAME, SUBAGENT_TOOL_NAME } from "../tools/tool-names.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonString } from "./session-json.ts";

interface RecordedChild {
	id: string;
	name: string;
	inbox: string;
	agent: string | undefined;
}

const LAUNCH_TOOLS: ReadonlySet<string> = new Set([SUBAGENT_TOOL_NAME, SUBAGENT_RESUME_TOOL_NAME]);

function childOf(details: JsonValue | undefined, ownInbox: string) {
	if (!isJsonObject(details) || readJsonString(details.parentInbox) !== ownInbox) return undefined;
	const id = readJsonString(details.id);
	const inbox = readJsonString(details.inbox);

	if (!id || !inbox) return undefined;

	return { id, name: readJsonString(details.name) ?? id, inbox, agent: readJsonString(details.agent) } satisfies
		| RecordedChild
		| undefined;
}

function childrenOf(details: JsonValue | undefined, ownInbox: string) {
	const batch = isJsonObject(details) && Array.isArray(details.children) ? details.children : [details];

	return batch.flatMap((item) => childOf(item, ownInbox) ?? []) satisfies RecordedChild[];
}

export function recordedChildren(entries: readonly SessionEntry[], ownInbox: string) {
	const children: RecordedChild[] = [];

	for (const entry of entries) {
		if (entry.type !== "message" || entry.message.role !== "toolResult") continue;

		if (!LAUNCH_TOOLS.has(entry.message.toolName)) continue;
		children.push(...childrenOf(parseJson(JSON.stringify(entry.message.details ?? null)), ownInbox));
	}

	return children satisfies RecordedChild[];
}
