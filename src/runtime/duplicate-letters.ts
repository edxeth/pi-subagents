import { createHash } from "node:crypto";
import type { Letter } from "../session/inbox.ts";

const DUPLICATE_WINDOW_MS = 10_000;

const FINGERPRINT_HEX_LENGTH = 32;

const DUPLICATE_DROP =
	"the duplicate check dropped it: the same text and kind with the same reply_to from this sender within 10 s";

interface Mark {
	fingerprint: string;
	sentAt: number;
	letterId?: string;
	until?: number;
}

export interface DuplicateSlot {
	recentLetters?: Map<string, Mark[]>;
}

function fingerprintOf(letter: Letter) {
	return createHash("sha256")
		.update(JSON.stringify([letter.kind, letter.body, letter.replyTo ?? null, letter.target?.callId ?? null]))
		.digest("hex")
		.slice(0, FINGERPRINT_HEX_LENGTH);
}

export function endDuplicateWindow(slot: DuplicateSlot, letterId: string, at: number) {
	for (const marks of slot.recentLetters?.values() ?? []) {
		for (const mark of marks) if (mark.letterId === letterId) mark.until = at;
	}
}

export function duplicateRefusal(slot: DuplicateSlot, letter: Letter) {
	if (letter.kind === "question") return undefined;
	const recent = (slot.recentLetters ??= new Map<string, Mark[]>());
	const fingerprint = fingerprintOf(letter);
	const marks = recent.get(letter.from.inbox) ?? [];

	if (
		marks.some(
			(mark) =>
				mark.fingerprint === fingerprint &&
				Math.abs(letter.sentAt - mark.sentAt) <= DUPLICATE_WINDOW_MS &&
				(mark.until === undefined || letter.sentAt < mark.until),
		)
	) {
		return DUPLICATE_DROP;
	}

	const newest = Math.max(letter.sentAt, ...marks.map((mark) => mark.sentAt));

	recent.set(letter.from.inbox, [
		...marks.filter((mark) => mark.sentAt >= newest - DUPLICATE_WINDOW_MS),
		{ fingerprint, sentAt: letter.sentAt, letterId: letter.id },
	]);

	return undefined;
}
