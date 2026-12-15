import type { Letter, MessageKind } from "../session/inbox.ts";
import { inlinePlain } from "../tools/jobs/jobs-plain-text.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

export const AWAITED_STATE = "waiting for your result; your parent reads this after you finish";

export const STOPPED_STATE = "recorded without a turn because the session was stopped";

export const CUTOFF_STATE = "finishing; it reads this before its run ends";

export const IDLE_STATE = "idle; it reads this at its next turn";

const STOPPED_ANSWER =
	/^recorded without a turn: the session was stopped with Escape, so this answer to (\S+) starts no turn; it goes on when someone types in its pane$/;

const UNANSWERING_NOTE =
	/^idle; this note does not answer question (\S+) and starts no turn: reply with reply_to \S+, or send a request$/;

// WARNING: the receipt of a letter shown without a turn names why and the one move that helps, so a reply never reads as a success while the receiver stays idle.
export function quietState(
	stopped: boolean,
	letter: Pick<Letter, "kind">,
	relation: EnvelopeRelation,
	openQuestionId: string | undefined,
	answers: boolean,
) {
	if (stopped) {
		return answers
			? `recorded without a turn: the session was stopped with Escape, so this answer to ${openQuestionId} starts no turn; it goes on when someone types in its pane`
			: STOPPED_STATE;
	}

	if (openQuestionId !== undefined && !answers && relation === "parent" && letter.kind === "note") {
		return `idle; this note does not answer question ${openQuestionId} and starts no turn: reply with reply_to ${openQuestionId}, or send a request`;
	}

	return IDLE_STATE;
}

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

const MOVED_PREFIX = "moved its bash call to the background: job ";

const UNCONFIRMED_PREFIX = "move not confirmed";

// WARNING: the delivery part of a move's state: the receiver writes SILENT_DELIVERY for a letter without text; the sender writes NOTE_DELIVERED once the receiver took a letter with text as a request.
export const SILENT_DELIVERY = "the letter has no text, so nothing was delivered";

export const NOTE_DELIVERED = "the note is delivered as a request";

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

function partsAfter(state: string | undefined, prefix: string) {
	if (!state?.startsWith(prefix)) return undefined;
	const rest = state.slice(prefix.length);
	const split = rest.indexOf("\n");

	return split < 0 ? { head: rest, delivery: "" } : { head: rest.slice(0, split), delivery: rest.slice(split + 1) };
}

export function notMovedParts(state: string | undefined) {
	const parts = partsAfter(state, NOT_MOVED_PREFIX);

	return parts && { reason: parts.head, delivery: parts.delivery };
}

// WARNING: the sender's final word on a move (review F5): written over the receiver's provisional moving state once the move receipt said what happened, or that it said nothing.
export function movedState(jobId: string, delivery: string) {
	return `${MOVED_PREFIX}${jobId}\n${delivery}`;
}

export function unconfirmedState(delivery: string) {
	return `${UNCONFIRMED_PREFIX}\n${delivery}`;
}

type MoveVerdict =
	| { verdict: "moving" }
	| { verdict: "moved"; jobId: string; delivery: string }
	| { verdict: "not-moved"; reason: string; delivery: string }
	| { verdict: "unconfirmed"; delivery: string };

// WARNING: delivery and the move's verdict are separate facts: a provisional moving state establishes neither the move nor what reached the model.
export function moveVerdict(state: string | undefined) {
	if (isMovingState(state)) return { verdict: "moving" } satisfies MoveVerdict;
	const moved = partsAfter(state, MOVED_PREFIX);

	if (moved) return { verdict: "moved", jobId: moved.head, delivery: moved.delivery } satisfies MoveVerdict;
	const notMoved = notMovedParts(state);

	if (notMoved) return { verdict: "not-moved", ...notMoved } satisfies MoveVerdict;
	const unconfirmed = partsAfter(state, UNCONFIRMED_PREFIX);

	return unconfirmed && unconfirmed.head === ""
		? ({ verdict: "unconfirmed", delivery: unconfirmed.delivery } satisfies MoveVerdict)
		: undefined;
}

// WARNING: what reached the receiver's model with a move letter, in the operator's words; empty when the state does not say.
function plainDelivery(delivery: string) {
	if (delivery === "") return "";

	if (delivery === SILENT_DELIVERY) return "nothing delivered: the letter had no text";

	if (delivery === NOTE_DELIVERED) return "the note is delivered as a request";

	return `the note is delivered as a request: ${plainOrdinaryState(delivery)}`;
}

function plainMoveState(move: MoveVerdict) {
	if (move.verdict === "moving") return "asked to move its bash call; the move is not confirmed";

	const head =
		move.verdict === "moved"
			? `moved its bash call to the background as job ${move.jobId}`
			: move.verdict === "not-moved"
				? `nothing moved: ${move.reason}`
				: "the move is not confirmed";

	const delivery = plainDelivery(move.delivery);

	return delivery === "" ? head : `${head}; ${delivery}`;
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

// WARNING: a state comes from the receiver's runtime, never trusted: the result passes the operator-safe inline boundary (review F4).
export function plainReceiptState(state: string) {
	if (isInterruptingState(state)) return "stops its current call and reads it now";

	const move = moveVerdict(state);

	return inlinePlain(move ? plainMoveState(move) : plainOrdinaryState(state));
}

function plainOrdinaryState(state: string) {
	const busy = /^running ([\s\S]*) for (\d+m \d+s|\d+s)$/.exec(state);

	if (busy) return `reads it after its ${busy[1] || "current tool"} call (${busy[2]} so far)`;

	const stoppedAnswer = STOPPED_ANSWER.exec(state);

	if (stoppedAnswer) return `stopped with Escape; reads the answer to ${stoppedAnswer[1]} when someone types there`;
	const unanswering = UNANSWERING_NOTE.exec(state);

	if (unanswering) return `idle; this note does not answer ${unanswering[1]} and starts no turn`;

	const waiting = /^waiting for (your|its parent's) answer to \S+; (.+)$/.exec(state);

	if (waiting) {
		const whose = waiting[1];

		return waiting[2]?.endsWith("ends its wait")
			? `was waiting for ${whose} answer; this ends the wait`
			: `waits for ${whose} answer; reads this note after it`;
	}

	return PLAIN_STATES.get(state) ?? state;
}
