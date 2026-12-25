import { countUnreadFrom } from "./inbox.ts";
import { KIND_DIRECTIONS } from "./kind-direction.ts";
import type { MessageRecipient } from "./message-sender.ts";
import { refused } from "../text/refusal.ts";
import type { EnvelopeRelation } from "./tree/tree-view.ts";
import { unansweredChildQuestion } from "./questions/unanswered-child-questions.ts";

const IN_FLIGHT_LETTERS = 4;

export function inFlightRefusal(
	recipient: MessageRecipient,
	relation: EnvelopeRelation,
	message: { kind: string; replyTo: string | undefined },
	senderInbox: string,
) {
	if (KIND_DIRECTIONS.get(message.kind)?.to === relation) return undefined;

	if (message.replyTo !== undefined && unansweredChildQuestion(recipient.inbox, 0)?.questionId === message.replyTo) {
		return undefined;
	}

	const unread = countUnreadFrom(recipient.inbox, senderInbox);

	if (unread < IN_FLIGHT_LETTERS) return undefined;

	const ask =
		relation === "parent"
			? " If your parent must act before you can go on, ask a question (kind question): it is never refused for this reason and wakes an idle parent."
			: "";

	return refused(
		`${recipient.label} has not read your last ${unread} messages; it reads them at its next turn. Send it nothing more until then, and do not poll: go on with your task, and put what you meant to send in your final report.${ask}`,
	);
}
