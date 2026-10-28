import type { Letter } from "../session/inbox.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * The receiver state a receipt names (ADR 0006, "Receipts"): the sender of a
 * letter learns what the receiver was doing when its runtime took the letter,
 * never whether the model read it. The receiver (`message-receiver.ts`)
 * chooses the state; this module owns the texts.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** The receipt state for a child whose parent waits for its result. */
export const AWAITED_STATE = "waiting for your result; your parent reads this after you finish";

/** The receipt state while the operator's stop holds (ADR 0006, "Interactive, run just stopped by Escape"). */
export const STOPPED_STATE = "recorded without a turn because the session was stopped";

const BUSY_UNIT_SECONDS = 60;

function formatAge(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));

	if (seconds < BUSY_UNIT_SECONDS) return `${seconds}s`;

	return `${Math.floor(seconds / BUSY_UNIT_SECONDS)}m ${seconds % BUSY_UNIT_SECONDS}s`;
}

/** The state of a receiver inside a run: its oldest open tool call and that call's age, or "working" between calls. */
export function busyState(openTools: Iterable<{ name: string; startedAt: number }>, now = Date.now()): string {
	let oldest: { name: string; startedAt: number } | undefined;

	for (const tool of openTools) if (!oldest || tool.startedAt < oldest.startedAt) oldest = tool;

	return oldest ? `running ${oldest.name} for ${formatAge(now - oldest.startedAt)}` : "working";
}

/**
 * The state while this member waits for the answer to `questionId` (ticket
 * 14): the sender learns what the letter it just sent does to the wait. The
 * answer and a letter that is not a note end it; a note waits for the wait to
 * end, so the parent is told how to end it.
 */
export function waitingState(questionId: string, relation: EnvelopeRelation, letter: Letter, answers: boolean): string {
	const whose = relation === "parent" ? "your" : "its parent's";
	const waiting = `waiting for ${whose} answer to ${questionId}`;

	if (answers) return `${waiting}; this reply ends its wait`;

	if (letter.kind !== "note") return `${waiting}; this ${letter.kind} ends its wait`;

	const how =
		relation === "parent" ? `: reply with reply_to ${questionId}, or send a request` : " (a request would end it)";

	return `${waiting}; it reads this note when the wait ends${how}`;
}
