import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { firstReplyFromParent } from "../inbox-transcript.ts";
import type { EnvelopeRelation } from "../tree/tree-view.ts";
import { recordsAskedQuestion } from "./child-question.ts";
import { openQuestion, settlementOf } from "./open-question.ts";

export type ReplyStanding = "late" | "answered-before";

export function replyStanding(
	letter: { id: string; replyTo: string | undefined },
	relation: EnvelopeRelation,
	entries: readonly SessionEntry[],
) {
	const { replyTo } = letter;

	if (relation !== "parent" || replyTo === undefined || openQuestion()?.id === replyTo) return undefined;
	const settlement = settlementOf(replyTo);

	const answer = settlement?.as === "answered" ? settlement.letterId : firstReplyFromParent(entries, replyTo);

	if (answer !== undefined) return answer === letter.id ? undefined : "answered-before";

	return settlement?.as === "settled" || entries.some((entry) => recordsAskedQuestion(entry, replyTo))
		? "late"
		: undefined;
}
