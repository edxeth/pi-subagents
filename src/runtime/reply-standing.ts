import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isJsonObject, parseJson, readJsonString } from "../session/session-json.ts";
import { SUBAGENT_MESSAGE_CUSTOM_TYPE } from "./message-envelope.ts";
import type { MemberRelation } from "./message-rules.ts";
import { answeredBy, endedUnanswered, openQuestion } from "./open-question.ts";

/**
 * Where a reply from the parent stands against this member's questions
 * (ADR 0006, "Questions"; ticket 14), so the envelope can say so:
 *
 * - "late": it answers a question whose run already ended unanswered ("needs
 *   input" at a normal end or at the reply deadline), in this process or an
 *   earlier one of the same session (a resume). It arrives as an ordinary
 *   message; the run it would have answered is over.
 * - "answered-before": another letter already answered that question. It is
 *   shown, but it is not a second answer. Identical text with an identical
 *   `reply_to` within 10 s never gets here: the duplicate budget drops it.
 * - undefined: the answer to the open question (also when it is shown again
 *   after an Escape), or a reply to something that was no question.
 *
 * The facts come from this process (`open-question.ts`) and, for an earlier
 * process, from the session: the question's `subagent_message` tool result
 * (`details.kind` "question", `details.messageId`) and the shown letters
 * (`details.relation`, `details.replyTo`).
 *
 * Typebox-free: it runs in the child extension graph.
 */

export type ReplyStanding = "late" | "answered-before";

/** The tool whose results record this member's questions. */
const MESSAGE_TOOL = "subagent_message";

/** The first shown letter from the parent that replied to `questionId`, by the session. */
function firstReplyInSession(entries: readonly SessionEntry[], questionId: string): string | undefined {
	for (const entry of entries) {
		if (entry.type !== "custom_message" || entry.customType !== SUBAGENT_MESSAGE_CUSTOM_TYPE) continue;
		// The details as the JSON Pi persists, read like the transcript scan reads them.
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

/** Whether the session records `questionId` as a question this member sent (any path but a refusal). */
function askedInSession(entries: readonly SessionEntry[], questionId: string): boolean {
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
	relation: MemberRelation,
	entries: readonly SessionEntry[],
): ReplyStanding | undefined {
	const { replyTo } = letter;

	if (relation !== "parent" || replyTo === undefined || openQuestion()?.id === replyTo) return undefined;
	const answer = answeredBy(replyTo) ?? firstReplyInSession(entries, replyTo);

	if (answer !== undefined) return answer === letter.id ? undefined : "answered-before";

	return endedUnanswered(replyTo) || askedInSession(entries, replyTo) ? "late" : undefined;
}
