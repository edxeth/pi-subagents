import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "../message-envelope.ts";
import type { EnvelopeRelation } from "../tree/tree-view.ts";
import { answeredBy, endedUnanswered, openQuestion } from "./open-question.ts";

export type ReplyStanding = "late" | "answered-before";

const MESSAGE_TOOL = "subagent_message";

function firstReplyInSession(entries: readonly SessionEntry[], questionId: string) {
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== SUBAGENT_MESSAGE_CUSTOM_TYPE) continue;
		const details = parseJson(JSON.stringify(entry.details ?? null));

		if (
			isJsonObject(details) &&
			readJsonString(details.relation) === "parent" &&
			readJsonString(details.replyTo) === questionId
		) {
			return readJsonString(details.letterId);
		}
	}

	return undefined;
}

function askedInSession(entries: readonly SessionEntry[], questionId: string) {
	return entries.some((entry) => {
		if (entry.type !== "message" || entry.message.role !== "toolResult" || entry.message.toolName !== MESSAGE_TOOL) {
			return false;
		}

		const details = parseJson(JSON.stringify(entry.message.details ?? null));

		return (
			isJsonObject(details) &&
			readJsonString(details.kind) === "question" &&
			readJsonString(details.messageId) === questionId &&
			readJsonString(details.verdict) !== "refused"
		);
	});
}

export function replyStanding(
	letter: { id: string; replyTo: string | undefined },
	relation: EnvelopeRelation,
	entries: readonly SessionEntry[],
) {
	const { replyTo } = letter;

	if (relation !== "parent" || replyTo === undefined || openQuestion()?.id === replyTo) return undefined;
	const answer = answeredBy(replyTo) ?? firstReplyInSession(entries, replyTo);

	if (answer !== undefined) return answer === letter.id ? undefined : "answered-before";

	return endedUnanswered(replyTo) || askedInSession(entries, replyTo) ? "late" : undefined;
}
