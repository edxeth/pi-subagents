import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isJsonObject, parseJson, readJsonString } from "../../session/session-json.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "../message-envelope.ts";
import type { EnvelopeRelation } from "../tree/tree-view.ts";
import { recordsAskedQuestion } from "./child-question.ts";
import { openQuestion, settlementOf } from "./open-question.ts";

export type ReplyStanding = "late" | "answered-before";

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

export function replyStanding(
	letter: { id: string; replyTo: string | undefined },
	relation: EnvelopeRelation,
	entries: readonly SessionEntry[],
) {
	const { replyTo } = letter;

	if (relation !== "parent" || replyTo === undefined || openQuestion()?.id === replyTo) return undefined;
	const settlement = settlementOf(replyTo);

	const answer = settlement?.as === "answered" ? settlement.letterId : firstReplyInSession(entries, replyTo);

	if (answer !== undefined) return answer === letter.id ? undefined : "answered-before";

	return settlement?.as === "settled" || entries.some((entry) => recordsAskedQuestion(entry, replyTo))
		? "late"
		: undefined;
}
