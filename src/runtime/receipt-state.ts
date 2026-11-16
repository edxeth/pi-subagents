import type { Letter, MessageKind } from "../session/inbox.ts";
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

/** The receipt state for a letter shown while the receiver's run is ending: it reads the letter before the end. */
export const CUTOFF_STATE = "finishing; it reads this before its run ends";

/** The receipt state for a letter recorded without a turn, read at the receiver's next one. */
export const IDLE_STATE = "idle; it reads this at its next turn";

/** The receipt state for a letter that woke an idle receiver; any kind but a note reads as a request. */
export function wakeState(kind: MessageKind): string {
	return kind === "note" ? "idle; this note starts a turn" : "idle; this request starts a turn";
}

/** The receipt state of a receiver between tool calls of its run. */
const WORKING_STATE = "working";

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

	return oldest ? `running ${oldest.name} for ${formatAge(now - oldest.startedAt)}` : WORKING_STATE;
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

/** The fixed states in plain words. */
const PLAIN_STATES = new Map([
	[WORKING_STATE, "reads it at its next step"],
	[wakeState("note"), "was idle; starts on it now"],
	[wakeState("request"), "was idle; starts on it now"],
	[IDLE_STATE, "idle; reads it when it next starts working"],
	[CUTOFF_STATE, "reads it before it finishes"],
	[AWAITED_STATE, "reads it after your final report"],
	[STOPPED_STATE, "stopped with Escape; reads it when someone types there"],
]);

/**
 * The receipt state in plain words for the sender's own screen: no agent
 * jargon and no message ids. The model keeps reading the state as written.
 * A state this version does not write (a receiver of another version) shows
 * as written.
 */
export function plainReceiptState(state: string): string {
	// Tool names are free text; the age at the end (`formatAge`) ends the name.
	const busy = /^running ([\s\S]*) for (\d+m \d+s|\d+s)$/.exec(state);

	if (busy) return `reads it after its ${busy[1] || "current tool"} call (${busy[2]} so far)`;

	const waiting = /^waiting for (your|its parent's) answer to \S+; (.+)$/.exec(state);

	if (waiting) {
		const whose = waiting[1];

		return waiting[2]?.endsWith("ends its wait")
			? `was waiting for ${whose} answer; this ends the wait`
			: `waits for ${whose} answer; reads this note after it`;
	}

	return PLAIN_STATES.get(state) ?? state;
}
