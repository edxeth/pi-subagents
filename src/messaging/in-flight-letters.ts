import { countUnreadFrom } from "./inbox.ts";
import type { MessageRecipient } from "./message-sender.ts";
import type { MemberRelation } from "./message-rules.ts";
import { unansweredChildQuestion } from "./questions/unanswered-child-questions.ts";

const IN_FLIGHT_LETTERS = 4;

export function inFlightRefusal(
	recipient: MessageRecipient,
	relation: MemberRelation,
	message: { kind: string; replyTo: string | undefined },
	senderInbox: string,
) {
	if (message.kind === "question") return undefined;

	if ((message.kind === "interrupt" || message.kind === "background") && relation === "child") return undefined;

	if (message.replyTo !== undefined && unansweredChildQuestion(recipient.inbox, 0)?.questionId === message.replyTo) {
		return undefined;
	}

	const unread = countUnreadFrom(recipient.inbox, senderInbox);

	if (unread < IN_FLIGHT_LETTERS) return undefined;

	const ask =
		relation === "parent"
			? " If your parent must act before you can go on, ask a question (kind question): it is never refused for this reason and wakes an idle parent."
			: "";

	return `Refused: ${recipient.label} has not read your last ${unread} messages; it reads them at its next turn. Send it nothing more until then, and do not poll: go on with your task, and put what you meant to send in your final report.${ask}`;
}
