import {
	createLetterId,
	isLetterId,
	type Letter,
	type LetterOrigin,
	type LetterSender,
	type MessageKind,
	type MoveTarget,
	pruneStaleReceipts,
	takeReceipt,
	writeLetter,
} from "../session/inbox.ts";
import { bodySizeRefusal } from "./message-limits.ts";
import { noteReplySent } from "./unanswered-child-questions.ts";
import type { MemberRelation } from "./message-rules.ts";

const RECEIPT_WAIT_MS = 2000;

const RECEIPT_POLL_MS = 50;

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

export interface ReceiptWait {
	timeoutMs?: number;
	pollMs?: number;
	signal?: AbortSignal;
}

export function outgoingMessageRefusal(message: OutgoingMessage, relation: MemberRelation) {
	if (message.replyTo !== undefined && !isLetterId(message.replyTo)) {
		return "Refused: reply_to must be the id of a message, such as m-1a2b3c4d.";
	}

	const tooLarge = bodySizeRefusal(message.body);

	if (tooLarge) return `Refused: ${tooLarge}. Put longer content in a file and send its path.`;

	if (message.kind === "question" && relation !== "parent") {
		return 'Refused: a question goes only from a child to its own parent. Use kind "request" to ask for an answer.';
	}

	if (message.kind === "interrupt" && relation !== "child") {
		return 'Refused: an interrupt goes only from a parent to its own child. Use kind "request" instead.';
	}

	if (message.kind === "background" && relation !== "child") {
		return 'Refused: a background move goes only from a parent to its own child. Use kind "request" instead.';
	}

	return undefined;
}

function delay(ms: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve) => {
		// WARNING: not unref'd: the tool call awaits it, and it ends within the receipt wait.
		const timer = setTimeout(done, ms);

		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}

		signal?.addEventListener("abort", done, { once: true });
	});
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
	const { inbox } = recipient;
	const deadline = Date.now() + (wait.timeoutMs ?? RECEIPT_WAIT_MS);

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt?.verdict === "accepted") {
			return {
				verdict: "accepted",
				messageId: id,
				text: `Accepted by ${recipient.label} (${receipt.detail}). Message id: ${id}.`,
				state: receipt.detail,
			} satisfies SendReceipt;
		}

		if (receipt?.verdict === "dropped") {
			return {
				verdict: "dropped",
				messageId: id,
				text: `Dropped by ${recipient.label}: ${receipt.detail}.`,
				reason: receipt.detail,
			} satisfies SendReceipt;
		}

		if (receipt?.verdict === "declined")
			return { verdict: "declined", messageId: id, text: receipt.detail } satisfies SendReceipt;

		if (Date.now() >= deadline || wait.signal?.aborted) break;
		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(wait.pollMs ?? RECEIPT_POLL_MS, wait.signal);
	}

	return {
		verdict: "queued",
		messageId: id,
		text: `Queued for ${recipient.label}: no receipt yet. Message id: ${id}.`,
	} satisfies SendReceipt;
}
