import {
	createLetterId,
	isLetterId,
	type LetterSender,
	type MessageKind,
	pruneStaleReceipts,
	takeReceipt,
	writeLetter,
} from "../session/inbox.ts";
import { bodySizeRefusal } from "./message-limits.ts";
import { noteReplySent } from "./unanswered-child-questions.ts";
import type { MemberRelation } from "./message-rules.ts";

/**
 * The sender side of tree messaging (ADR 0006): write a letter into the
 * receiver's inbox and wait briefly for the receiver's receipt. A receipt never
 * says "delivered" or "read": a steer can wait behind a running tool call, and
 * nothing proves the model read it.
 *
 * Typebox-free, like the receiver, so the child extension graph can send too
 * (ticket 04, child to parent).
 */

/** How long the sender waits for a receipt; the receiver's poll backstop runs every second. */
const RECEIPT_WAIT_MS = 2000;

const RECEIPT_POLL_MS = 50;

/** Receipts older than this lost their sender, which reported "queued" and stopped waiting. */
const STALE_RECEIPT_AGE_MS = 10 * 60_000;

export interface OutgoingMessage {
	kind: MessageKind;
	body: string;
	replyTo: string | undefined;
}

export interface MessageRecipient {
	/** How receipts name the receiver, for example its handle. */
	label: string;
	inbox: string;
}

export interface SendReceipt {
	/** `declined` answers only a question (`src/session/inbox.ts`, `ReceiptVerdict`). */
	verdict: "accepted" | "queued" | "dropped" | "declined";
	messageId: string;
	text: string;
	/** The receiver's state an accepted receipt names (`message-receiver.ts`, `show`), for example `running bash for 3m 12s`. */
	state?: string;
	/** The receiver's reason a dropped receipt names, for example that the letter is too large. */
	reason?: string;
}

export interface ReceiptWait {
	timeoutMs?: number;
	pollMs?: number;
	signal?: AbortSignal;
}

/**
 * Why the tool refuses a message before writing it, or undefined. Address and
 * rule checks come first, in the caller. For a question this is checks 1 and 2
 * of ADR 0006, "Questions": the checks for every kind, then the target. Such a
 * refusal creates no open question, records no outcome and ends no run.
 */
export function outgoingMessageRefusal(message: OutgoingMessage, relation: MemberRelation): string | undefined {
	// The receiver copies a reply id into its envelope header, so only the id shape may pass.
	if (message.replyTo !== undefined && !isLetterId(message.replyTo)) {
		return "Refused: reply_to must be the id of a message, such as m-1a2b3c4d.";
	}

	const tooLarge = bodySizeRefusal(message.body);

	if (tooLarge) return `Refused: ${tooLarge}. Put longer content in a file and send its path.`;

	// A question goes only from a child to its own parent; the top-level session has no parent.
	if (message.kind === "question" && relation !== "parent") {
		return 'Refused: a question goes only from a child to its own parent. Use kind "request" to ask for an answer.';
	}

	return undefined;
}

function delay(ms: number, signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		// Not unref'd: the tool call awaits it, and it ends within the receipt wait.
		const timer = setTimeout(done, ms);

		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}

		signal?.addEventListener("abort", done, { once: true });
	});
}

/** Write the letter, then wait for its receipt until the time limit or an abort. */
export async function sendLetter(
	recipient: MessageRecipient,
	sender: LetterSender,
	message: OutgoingMessage,
	wait: ReceiptWait = {},
): Promise<SendReceipt> {
	const id = createLetterId();
	publishLetter(recipient, sender, message, id);
	const receipt = await awaitReceipt(recipient, id, wait);

	// Only a reply the receiver accepted answers that member's question; a queued one waits for its late receipt.
	noteReplySent(recipient.inbox, message.replyTo, receipt);

	return receipt;
}

/** Write the letter under `id` into the recipient's inbox; once this returns, a receiver may take it. */
export function publishLetter(
	recipient: MessageRecipient,
	sender: LetterSender,
	message: OutgoingMessage,
	id: string,
): void {
	const { inbox } = recipient;

	pruneStaleReceipts(inbox, STALE_RECEIPT_AGE_MS);
	writeLetter(inbox, {
		id,
		kind: message.kind,
		body: message.body,
		replyTo: message.replyTo,
		sentAt: Date.now(),
		from: sender,
	});
}

/** Wait for the receipt of a letter already written, until the time limit or an abort; "queued" when none came. */
export async function awaitReceipt(
	recipient: MessageRecipient,
	id: string,
	wait: ReceiptWait = {},
): Promise<SendReceipt> {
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
			};
		}

		if (receipt?.verdict === "dropped") {
			return {
				verdict: "dropped",
				messageId: id,
				text: `Dropped by ${recipient.label}: ${receipt.detail}.`,
				reason: receipt.detail,
			};
		}

		// The tool never shows this receipt: the text is the receiver's reason, which the ask-and-end result names.
		if (receipt?.verdict === "declined") return { verdict: "declined", messageId: id, text: receipt.detail };

		if (Date.now() >= deadline || wait.signal?.aborted) break;
		// Polling is sequential by nature: each read follows the previous delay.
		// oxlint-disable-next-line no-await-in-loop
		await delay(wait.pollMs ?? RECEIPT_POLL_MS, wait.signal);
	}

	return {
		verdict: "queued",
		messageId: id,
		text: `Queued for ${recipient.label}: no receipt yet. Message id: ${id}.`,
	};
}
