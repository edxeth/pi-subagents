import { emptyMessageSpend, type MessageBudgetSpend } from "../session/message-budget-record.ts";

/**
 * Limits of tree messages (ADR 0006, "Budgets"): refuse, never truncate.
 * The sender refuses a larger body before it writes a letter, and the receiver
 * drops a larger letter at intake. The per-task budgets below are counted by
 * the receiver (`message-budgets.ts`) against its own task, except the
 * sideways budget, which the sender counts (`message-send-ledger.ts`).
 */

/** Letters one receiver accepts from one sender per task. */
export const PAIR_LETTERS_PER_TASK = 8;

/** Letters one receiver accepts from all senders per task. */
export const RECEIVER_LETTERS_PER_TASK = 24;

/** Rendered bytes (UTF-8, header included) one receiver accepts from all senders per task: 24 KiB. */
export const RECEIVER_BYTES_PER_TASK = 24 * 1024;

/** Turns that letters may start in an idle receiver per task. */
export const WAKES_PER_TASK = 4;

/** Letters one sender sends per task to members that are neither its parent nor its children; the sender counts them. */
export const SIDEWAYS_LETTERS_PER_TASK = 2;

/** Identical text with the same `reply_to` from one sender within this window is a duplicate: 10 s. */
export const DUPLICATE_WINDOW_MS = 10_000;

/** A spend that leaves no budget, for a task whose spend cannot be read: fail closed until the next task. */
export function exhaustedMessageSpend(): MessageBudgetSpend {
	return {
		...emptyMessageSpend(),
		bytes: RECEIVER_BYTES_PER_TASK,
		wakes: WAKES_PER_TASK,
		sideways: SIDEWAYS_LETTERS_PER_TASK,
	};
}

/** The body cap in UTF-8 bytes: 2 KiB. */
const MESSAGE_BODY_LIMIT_BYTES = 2048;

/** The cap on everything the receiver's runtime writes around the body, in UTF-8 bytes. */
const ENVELOPE_LIMIT_BYTES = 512;

/** Why a body is too large, or undefined when it fits. */
export function bodySizeRefusal(body: string): string | undefined {
	const bytes = Buffer.byteLength(body, "utf8");

	if (bytes <= MESSAGE_BODY_LIMIT_BYTES) return undefined;

	return `the message is ${bytes} bytes; the limit is ${MESSAGE_BODY_LIMIT_BYTES} bytes (2 KiB)`;
}

/**
 * Why a rendered envelope is too large without its body, or undefined when it
 * fits. The sender's name, agent, folder and reply id all count; the body
 * never does, and it is never cut.
 */
export function envelopeSizeRefusal(envelope: string, body: string): string | undefined {
	const bytes = Buffer.byteLength(envelope, "utf8") - Buffer.byteLength(body, "utf8");

	if (bytes <= ENVELOPE_LIMIT_BYTES) return undefined;

	return `the envelope without the body is ${bytes} bytes; the limit is ${ENVELOPE_LIMIT_BYTES} bytes`;
}
