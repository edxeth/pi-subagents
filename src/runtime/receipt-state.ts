import type { Letter, MessageKind } from "../session/inbox.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

export const AWAITED_STATE = "waiting for your result; your parent reads this after you finish";

export const STOPPED_STATE = "recorded without a turn because the session was stopped";

export const CUTOFF_STATE = "finishing; it reads this before its run ends";

export const IDLE_STATE = "idle; it reads this at its next turn";

export function wakeState(kind: MessageKind) {
	return kind === "note" ? "idle; this note starts a turn" : "idle; this request starts a turn";
}

const WORKING_STATE = "working";

const BUSY_UNIT_SECONDS = 60;

function formatAge(ms: number) {
	const seconds = Math.max(0, Math.round(ms / 1000));

	if (seconds < BUSY_UNIT_SECONDS) return `${seconds}s`;

	return `${Math.floor(seconds / BUSY_UNIT_SECONDS)}m ${seconds % BUSY_UNIT_SECONDS}s`;
}

export function busyState(openTools: Iterable<{ name: string; startedAt: number }>, now = Date.now()) {
	let oldest: { name: string; startedAt: number } | undefined;

	for (const tool of openTools) if (!oldest || tool.startedAt < oldest.startedAt) oldest = tool;

	return oldest ? `running ${oldest.name} for ${formatAge(now - oldest.startedAt)}` : WORKING_STATE;
}

const INTERRUPTING_PREFIX = "stopping its run to read this";

export function interruptingState(openTools: Iterable<{ name: string; startedAt: number }>, now = Date.now()) {
	return `${INTERRUPTING_PREFIX} (${busyState(openTools, now)})`;
}

export function isInterruptingState(state: string | undefined) {
	return state?.startsWith(INTERRUPTING_PREFIX) === true;
}

const MOVING_PREFIX = "moving its bash call to the background";

const NOT_MOVED_PREFIX = "nothing moved: ";

export function movingState(openTools: Iterable<{ name: string; startedAt: number }>, now = Date.now()) {
	return `${MOVING_PREFIX} (${busyState(openTools, now)})`;
}

export function isMovingState(state: string | undefined) {
	return state?.startsWith(MOVING_PREFIX) === true;
}

// WARNING: a reason and a delivery state can each hold "; ", never a line break: the line break parts them.
export function notMovedState(reason: string, delivery: string) {
	return `${NOT_MOVED_PREFIX}${reason}\n${delivery}`;
}

export function notMovedParts(state: string | undefined) {
	if (!state?.startsWith(NOT_MOVED_PREFIX)) return undefined;
	const rest = state.slice(NOT_MOVED_PREFIX.length);
	const split = rest.indexOf("\n");

	return split < 0 ? { reason: rest, delivery: "" } : { reason: rest.slice(0, split), delivery: rest.slice(split + 1) };
}

export function waitingState(questionId: string, relation: EnvelopeRelation, letter: Letter, answers: boolean) {
	const whose = relation === "parent" ? "your" : "its parent's";
	const waiting = `waiting for ${whose} answer to ${questionId}`;

	if (answers) return `${waiting}; this reply ends its wait`;

	if (letter.kind !== "note") return `${waiting}; this ${letter.kind} ends its wait`;

	const how =
		relation === "parent" ? `: reply with reply_to ${questionId}, or send a request` : " (a request would end it)";

	return `${waiting}; it reads this note when the wait ends${how}`;
}

const PLAIN_STATES = new Map([
	[WORKING_STATE, "reads it at its next step"],
	[wakeState("note"), "was idle; starts on it now"],
	[wakeState("request"), "was idle; starts on it now"],
	[IDLE_STATE, "idle; reads it when it next starts working"],
	[CUTOFF_STATE, "reads it before it finishes"],
	[AWAITED_STATE, "reads it after your final report"],
	[STOPPED_STATE, "stopped with Escape; reads it when someone types there"],
]);

export function plainReceiptState(state: string) {
	if (isInterruptingState(state)) return "stops its current call and reads it now";

	if (isMovingState(state)) return "moves its bash call to the background and reads it now";

	const notMoved = notMovedParts(state);

	if (notMoved) return `nothing moved: ${notMoved.reason}`;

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
