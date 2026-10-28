import { countUnreadFrom } from "../session/inbox.ts";
import type { MessageRecipient } from "./message-sender.ts";
import type { MemberRelation } from "./message-rules.ts";
import { unansweredChildQuestion } from "./unanswered-child-questions.ts";

/**
 * The sender's in-flight limit (ADR 0006, "Flow control"): a sender may have
 * at most `IN_FLIGHT_LETTERS` unread letters waiting at one receiver; past
 * that its tool refuses before writing, and the limit clears as the receiver
 * reads. It bounds a receiver's backlog, and a priority group of the delivery
 * window (`delivery-window.ts`), without counting anything per task.
 *
 * Never refused for this reason: a question (one open question per member
 * bounds it, and it is how a child makes an idle parent act), and the reply to
 * the recipient's open question (the child waits for it).
 *
 * Unread means pending, or claimed by the receiver and not yet recorded by its
 * transcript (`countUnreadFrom`): Pi delivers one steer per turn, so a working
 * receiver's queued steers stay bounded too. Two sends in one parallel batch
 * can both pass at the limit, so a sender is at most one letter over it.
 *
 * Typebox-free: the child extension graph sends too.
 */

/** Unread letters one sender may have waiting at one receiver. */
const IN_FLIGHT_LETTERS = 4;

/** Why a message to `recipient` must not be written now, or undefined. */
export function inFlightRefusal(
	recipient: MessageRecipient,
	relation: MemberRelation,
	message: { kind: string; replyTo: string | undefined },
	senderInbox: string,
): string | undefined {
	if (message.kind === "question") return undefined;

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
