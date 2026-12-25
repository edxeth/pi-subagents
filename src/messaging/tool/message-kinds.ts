import { MESSAGE_KINDS, type MessageKind } from "../inbox.ts";
import { directionClause, ONE_WAY_KINDS, senderClause } from "../kind-direction.ts";
import { ACK_WAIT_MS } from "../receipt-wait.ts";

const ACK_WAIT = `the call waits up to ${ACK_WAIT_MS / 1000} s for the child to confirm.`;

interface KindFacts {
	noun: string;
	description: string;
}

const KIND_FACTS: Record<MessageKind, KindFacts> = {
	note: {
		noun: "Message",
		description:
			"note (default): read at the receiver's next step; does not wake an idle receiver, except your parent: a note to your parent starts its turn; a reply to your child's open question (reply_to its id) starts the child's turn as a request does. After the operator stopped the receiver with Escape, no message starts a turn until someone types there; the receipt says so.",
	},
	request: {
		noun: "Request",
		description: "request: wakes an idle receiver to act, and ends a child's wait for an answer.",
	},
	question: {
		noun: "Question",
		description: `question: ${directionClause(ONE_WAY_KINDS.question)}, when you cannot finish without the answer; one open question at a time. When your parent cannot answer while you run, a question ends your run at once as needs input, and your parent can resume you with the answer.`,
	},
	interrupt: {
		noun: "Interrupt",
		description: `interrupt: ${senderClause(ONE_WAY_KINDS.interrupt)}, when it must read this before its current call ends (a stuck or wrong command): it stops the child's running call, not the child, and the child goes on with your message; ${ACK_WAIT}`,
	},
	background: {
		noun: "Background move",
		description: `background: ${senderClause(ONE_WAY_KINDS.background)}, when its one running bash call takes long and the child should go on: the command keeps running as a job in the child, which gets its exit message later; ${ACK_WAIT}`,
	},
};

export const DEFAULT_MESSAGE_KIND: MessageKind = "note";

export function isMessageKind(value: string): value is MessageKind {
	return Object.hasOwn(KIND_FACTS, value);
}

export const MESSAGE_KINDS_DESCRIPTION = MESSAGE_KINDS.map((kind) => KIND_FACTS[kind].description).join(" ");

export function messageNoun(kind: string, replyTo: string | undefined) {
	if (kind !== "question" && replyTo) return "Reply";

	return KIND_FACTS[isMessageKind(kind) ? kind : DEFAULT_MESSAGE_KIND].noun;
}
