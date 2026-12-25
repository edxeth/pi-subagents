import {
	createLetterId,
	type Letter,
	type LetterOrigin,
	type LetterSender,
	type MessageKind,
	type MoveTarget,
	pruneStaleReceipts,
	takeReceipt,
	writeLetter,
} from "./inbox.ts";
import { noteReplySent } from "./questions/unanswered-child-questions.ts";
import { isLetterId } from "../session/inbox-names.ts";
import { KIND_DIRECTIONS } from "./kind-direction.ts";
import { pollReceipt, type ReceiptWait } from "./receipt-wait.ts";
import { refused } from "../text/refusal.ts";
import type { EnvelopeRelation } from "./tree/tree-view.ts";

const RECEIPT_WAIT_MS = 2000;

const STALE_RECEIPT_AGE_MS = 10 * 60_000;

export interface OutgoingMessage {
	kind: MessageKind;
	body: string;
	replyTo: string | undefined;
	origin?: LetterOrigin;
	target?: MoveTarget;
}

export interface MessageRecipient {
	label: string;
	inbox: string;
}

export interface SendReceipt {
	verdict: "accepted" | "queued" | "dropped" | "declined";
	messageId: string;
	text: string;
	state?: string;
	reason?: string;
}

export function outgoingMessageRefusal(message: OutgoingMessage, relation: EnvelopeRelation) {
	if (message.replyTo !== undefined && !isLetterId(message.replyTo)) {
		return refused("reply_to must be the id of a message, such as m-1a2b3c4d.");
	}

	const direction = KIND_DIRECTIONS.get(message.kind);

	if (direction && relation !== direction.to) return refused(`${direction.rule}. ${direction.instead}`);

	return undefined;
}

export async function sendLetter(
	recipient: MessageRecipient,
	sender: LetterSender,
	message: OutgoingMessage,
	wait: ReceiptWait = {},
) {
	const id = createLetterId();
	publishLetter(recipient, sender, message, id);
	const receipt = await awaitReceipt(recipient, id, wait);

	noteReplySent(recipient.inbox, message.replyTo, receipt);

	return receipt;
}

export function publishLetter(recipient: MessageRecipient, sender: LetterSender, message: OutgoingMessage, id: string) {
	const { inbox } = recipient;

	pruneStaleReceipts(inbox, STALE_RECEIPT_AGE_MS);

	const letter: Letter = {
		id,
		kind: message.kind,
		body: message.body,
		replyTo: message.replyTo,
		sentAt: Date.now(),
		from: sender,
	};

	if (message.origin !== undefined) letter.origin = message.origin;

	if (message.target !== undefined) letter.target = message.target;
	writeLetter(inbox, letter);
}

export async function awaitReceipt(recipient: MessageRecipient, id: string, wait: ReceiptWait = {}) {
	const receipt = await pollReceipt(
		() => takeReceipt(recipient.inbox, id),
		wait.timeoutMs ?? RECEIPT_WAIT_MS,
		wait.signal,
	);

	switch (receipt?.verdict) {
		case "accepted":
			return {
				verdict: "accepted",
				messageId: id,
				text: `Accepted by ${recipient.label} (${receipt.detail}). Message id: ${id}.`,
				state: receipt.detail,
			} satisfies SendReceipt;
		case "dropped":
			return {
				verdict: "dropped",
				messageId: id,
				text: `Dropped by ${recipient.label}: ${receipt.detail}.`,
				reason: receipt.detail,
			} satisfies SendReceipt;
		case "declined":
			return { verdict: "declined", messageId: id, text: receipt.detail } satisfies SendReceipt;
		default:
			return {
				verdict: "queued",
				messageId: id,
				text: `Queued for ${recipient.label}: no receipt yet. Message id: ${id}.`,
			} satisfies SendReceipt;
	}
}
