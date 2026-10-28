import { createHash } from "node:crypto";
import type { Letter } from "../session/inbox.ts";

/**
 * The duplicate drop (ADR 0006, "Flow control"): the same text of the same
 * kind with the same `reply_to` from one sender within 10 s of the sender's
 * clock is dropped. It breaks a model that re-sends in a retry loop; it spends
 * nothing and counts nothing else. The same text as a request after a note is
 * not a repeat but an escalation: a request wakes an idle receiver and ends a
 * wait for an answer where the note did not, so it passes. A question is never
 * a duplicate: a member has one open question at a time, so the same text
 * again comes after its answer and is a new question (a live loop that asked
 * "Next?" every few seconds lost every second question to this check). The
 * marks live in the receiver's reload slot, pruned to the window, so the state
 * stays small whatever the length of a task.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Identical text and kind with the same `reply_to` from one sender within this window is a duplicate: 10 s. */
const DUPLICATE_WINDOW_MS = 10_000;

/** Hex digits of the body hash kept per letter; collisions only matter within one sender's 10 s window. */
const FINGERPRINT_HEX_LENGTH = 32;

const DUPLICATE_DROP =
	"the duplicate check dropped it: the same text and kind with the same reply_to from this sender within 10 s";

interface Mark {
	fingerprint: string;
	sentAt: number;
}

/** Per sender inbox, the letters of its last 10 s; kept in the receiver's reload slot. */
export interface DuplicateSlot {
	recentLetters?: Map<string, Mark[]>;
}

function fingerprintOf(letter: Letter): string {
	return createHash("sha256")
		.update(JSON.stringify([letter.kind, letter.body, letter.replyTo ?? null]))
		.digest("hex")
		.slice(0, FINGERPRINT_HEX_LENGTH);
}

/** Why `letter` is a duplicate, or undefined after recording it as seen. */
export function duplicateRefusal(slot: DuplicateSlot, letter: Letter): string | undefined {
	if (letter.kind === "question") return undefined;
	const recent = (slot.recentLetters ??= new Map<string, Mark[]>());
	const fingerprint = fingerprintOf(letter);
	const marks = recent.get(letter.from.inbox) ?? [];

	if (
		marks.some(
			(mark) => mark.fingerprint === fingerprint && Math.abs(letter.sentAt - mark.sentAt) <= DUPLICATE_WINDOW_MS,
		)
	) {
		return DUPLICATE_DROP;
	}

	const newest = Math.max(letter.sentAt, ...marks.map((mark) => mark.sentAt));

	recent.set(letter.from.inbox, [
		...marks.filter((mark) => mark.sentAt >= newest - DUPLICATE_WINDOW_MS),
		{ fingerprint, sentAt: letter.sentAt },
	]);

	return undefined;
}
