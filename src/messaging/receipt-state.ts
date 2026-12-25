import type { Letter, MessageKind } from "./inbox.ts";
import { inlinePlain } from "../text/plain-text.ts";
import { formatElapsedSince } from "../text/elapsed-format.ts";
import type { EnvelopeRelation } from "./tree/tree-view.ts";

type MoveState =
	| { kind: "moving" }
	| { kind: "moved"; jobId: string; delivery: string }
	| { kind: "not-moved"; reason: string; noCall: boolean; delivery: string }
	| { kind: "unconfirmed"; delivery: string };

type OrdinaryState =
	| { kind: "working" | "waking" | "idle" | "cutoff" | "awaited" | "stopped" | "interrupting" | "unknown" }
	| { kind: "running"; tool: string; ran: string }
	| { kind: "stopped-answer" | "unanswering-note"; questionId: string }
	| { kind: "waiting"; whose: string; ends: boolean };

// WARNING: a receipt carries its state as text (a child of another version writes or reads it): the functions below write it, readReceiptState alone reads it back.
type ReceiptState = MoveState | OrdinaryState;

interface OpenTool {
	name: string;
	startedAt: number;
}

export const AWAITED_STATE = "waiting for your result; your parent reads this after you finish";

export const STOPPED_STATE = "recorded without a turn because the session was stopped";

export const CUTOFF_STATE = "finishing; it reads this before its run ends";

export const IDLE_STATE = "idle; it reads this at its next turn";

const WORKING_STATE = "working";

const WAKING_NOTE = "idle; this note starts a turn";

const WAKING_REQUEST = "idle; this request starts a turn";

const FIXED_STATES: ReadonlyMap<string, OrdinaryState> = new Map([
	[WORKING_STATE, { kind: "working" }],
	[WAKING_NOTE, { kind: "waking" }],
	[WAKING_REQUEST, { kind: "waking" }],
	[IDLE_STATE, { kind: "idle" }],
	[CUTOFF_STATE, { kind: "cutoff" }],
	[AWAITED_STATE, { kind: "awaited" }],
	[STOPPED_STATE, { kind: "stopped" }],
]);

function questionState(before: string, after: (questionId: string) => string) {
	const write = (questionId: string) => `${before}${questionId}${after(questionId)}`;

	return {
		write,
		read(state: string) {
			if (!state.startsWith(before)) return undefined;
			const [questionId] = state.slice(before.length).split(/[\s:,;]/, 1);

			return questionId && state === write(questionId) ? questionId : undefined;
		},
	};
}

const STOPPED_ANSWER = questionState(
	"recorded without a turn: the session was stopped with Escape, so this answer to ",
	() => " starts no turn; it goes on when someone types in its pane",
);

const UNANSWERING_NOTE = questionState(
	"idle; this note does not answer question ",
	(questionId) => ` and starts no turn: reply with reply_to ${questionId}, or send a request`,
);

// WARNING: the receipt of a letter shown without a turn names why and the one move that helps, so a reply never reads as a success while the receiver stays idle.
export function quietState(
	stopped: boolean,
	letter: Pick<Letter, "kind">,
	relation: EnvelopeRelation,
	openQuestionId: string | undefined,
	answers: boolean,
) {
	if (stopped) return answers && openQuestionId !== undefined ? STOPPED_ANSWER.write(openQuestionId) : STOPPED_STATE;

	if (openQuestionId !== undefined && !answers && relation === "parent" && letter.kind === "note") {
		return UNANSWERING_NOTE.write(openQuestionId);
	}

	return IDLE_STATE;
}

export function wakeState(kind: MessageKind) {
	return kind === "note" ? WAKING_NOTE : WAKING_REQUEST;
}

const RUNNING_PREFIX = "running ";

const RUNNING_AGE = " for ";

export function busyState(openTools: Iterable<OpenTool>, now = Date.now()) {
	let oldest: OpenTool | undefined;

	for (const tool of openTools) if (!oldest || tool.startedAt < oldest.startedAt) oldest = tool;

	return oldest
		? `${RUNNING_PREFIX}${oldest.name}${RUNNING_AGE}${formatElapsedSince(oldest.startedAt, now)}`
		: WORKING_STATE;
}

function readRunning(state: string) {
	const age = state.lastIndexOf(RUNNING_AGE);

	if (!state.startsWith(RUNNING_PREFIX) || age < RUNNING_PREFIX.length) return undefined;

	return {
		kind: "running",
		tool: state.slice(RUNNING_PREFIX.length, age),
		ran: state.slice(age + RUNNING_AGE.length),
	} satisfies OrdinaryState;
}

const WAITER = { parent: "your", other: "its parent's" };

const ENDS_WAIT = " ends its wait";

function waitingPrefix(whose: string) {
	return `waiting for ${whose} answer to `;
}

export function waitingState(questionId: string, relation: EnvelopeRelation, letter: Letter, answers: boolean) {
	const fromParent = relation === "parent";
	const waiting = `${waitingPrefix(fromParent ? WAITER.parent : WAITER.other)}${questionId}`;

	if (answers) return `${waiting}; this reply${ENDS_WAIT}`;

	if (letter.kind !== "note") return `${waiting}; this ${letter.kind}${ENDS_WAIT}`;
	const how = fromParent ? `: reply with reply_to ${questionId}, or send a request` : " (a request would end it)";

	return `${waiting}; it reads this note when the wait ends${how}`;
}

function readWaiting(state: string) {
	const whose = Object.values(WAITER).find((waiter) => state.startsWith(waitingPrefix(waiter)));

	return whose === undefined
		? undefined
		: ({ kind: "waiting", whose, ends: state.endsWith(ENDS_WAIT) } satisfies OrdinaryState);
}

const INTERRUPTING_PREFIX = "stopping its run to read this";

export function interruptingState(openTools: Iterable<OpenTool>, now = Date.now()) {
	return `${INTERRUPTING_PREFIX} (${busyState(openTools, now)})`;
}

const MOVING_PREFIX = "moving its bash call to the background";

const NOT_MOVED_PREFIX = "nothing moved: ";

const NO_CALL_PREFIX = "no bash call";

const MOVED_PREFIX = "moved its bash call to the background: job ";

const UNCONFIRMED_STATE = "move not confirmed";

export const SILENT_DELIVERY = "the letter has no text, so nothing was delivered";

export const NOTE_DELIVERED = "the note is delivered as a request";

// WARNING: what a move letter delivers besides the move: one with text is shown as a request, one without text nothing.
export function moveDelivery(body: string) {
	return body.trim() === "" ? SILENT_DELIVERY : NOTE_DELIVERED;
}

export function movingState(openTools: Iterable<OpenTool>, now = Date.now()) {
	return `${MOVING_PREFIX} (${busyState(openTools, now)})`;
}

// WARNING: the reason of a move that found no bash call to move: readReceiptState reads it back as `noCall`.
export function noCallReason(busy: string) {
	return `${NO_CALL_PREFIX} of its run is running (${busy})`;
}

// WARNING: a reason and a delivery state can each hold "; ", never a line break: the line break parts them.
export function notMovedState(reason: string, delivery: string) {
	return `${NOT_MOVED_PREFIX}${reason}\n${delivery}`;
}

// WARNING: the sender's final word on a move (review F5): written over the receiver's provisional moving state once the move receipt said what happened, or that it said nothing.
export function movedState(jobId: string, delivery: string) {
	return `${MOVED_PREFIX}${jobId}\n${delivery}`;
}

export function unconfirmedState(delivery: string) {
	return `${UNCONFIRMED_STATE}\n${delivery}`;
}

// WARNING: delivery and the move's verdict are separate facts: a provisional moving state establishes neither the move nor what reached the model.
function readMove(state: string) {
	if (state.startsWith(MOVING_PREFIX)) return { kind: "moving" } satisfies MoveState;
	const split = state.indexOf("\n");
	const head = split < 0 ? state : state.slice(0, split);
	const delivery = split < 0 ? "" : state.slice(split + 1);

	if (head.startsWith(MOVED_PREFIX)) {
		return { kind: "moved", jobId: head.slice(MOVED_PREFIX.length), delivery } satisfies MoveState;
	}

	if (head.startsWith(NOT_MOVED_PREFIX)) {
		const reason = head.slice(NOT_MOVED_PREFIX.length);

		return { kind: "not-moved", reason, noCall: reason.startsWith(NO_CALL_PREFIX), delivery } satisfies MoveState;
	}

	return head === UNCONFIRMED_STATE ? ({ kind: "unconfirmed", delivery } satisfies MoveState) : undefined;
}

function readOrdinary(state: string) {
	const fixed = FIXED_STATES.get(state);

	if (fixed) return fixed;

	if (state.startsWith(INTERRUPTING_PREFIX)) return { kind: "interrupting" } satisfies OrdinaryState;
	const stoppedAnswer = STOPPED_ANSWER.read(state);

	if (stoppedAnswer) return { kind: "stopped-answer", questionId: stoppedAnswer } satisfies OrdinaryState;
	const unanswered = UNANSWERING_NOTE.read(state);

	if (unanswered) return { kind: "unanswering-note", questionId: unanswered } satisfies OrdinaryState;

	return readRunning(state) ?? readWaiting(state) ?? ({ kind: "unknown" } satisfies OrdinaryState);
}

export function readReceiptState(state = "") {
	return (readMove(state) ?? readOrdinary(state)) satisfies ReceiptState;
}

function plainOrdinary(read: OrdinaryState, state: string) {
	switch (read.kind) {
		case "working":
			return "reads it at its next step";
		case "waking":
			return "was idle; starts on it now";
		case "idle":
			return "idle; reads it when it next starts working";
		case "cutoff":
			return "reads it before it finishes";
		case "awaited":
			return "reads it after your final report";
		case "stopped":
			return "stopped with Escape; reads it when someone types there";
		case "interrupting":
			return "stops its current call and reads it now";
		case "running":
			return `reads it after its ${read.tool || "current tool"} call (${read.ran} so far)`;
		case "stopped-answer":
			return `stopped with Escape; reads the answer to ${read.questionId} when someone types there`;
		case "unanswering-note":
			return `idle; this note does not answer ${read.questionId} and starts no turn`;
		case "waiting":
			return read.ends
				? `was waiting for ${read.whose} answer; this ends the wait`
				: `waits for ${read.whose} answer; reads this note after it`;
		default:
			return state;
	}
}

function plainDelivery(delivery: string) {
	if (delivery === "") return "";

	if (delivery === SILENT_DELIVERY) return "; nothing delivered: the letter had no text";

	if (delivery === NOTE_DELIVERED) return "; the note is delivered as a request";

	return `; the note is delivered as a request: ${plainOrdinary(readOrdinary(delivery), delivery)}`;
}

function plainState(state: string) {
	const read = readReceiptState(state);

	switch (read.kind) {
		case "moving":
			return "asked to move its bash call; the move is not confirmed";
		case "moved":
			return `moved its bash call to the background as job ${read.jobId}${plainDelivery(read.delivery)}`;
		case "not-moved":
			return `nothing moved: ${read.reason}${plainDelivery(read.delivery)}`;
		case "unconfirmed":
			return `the move is not confirmed${plainDelivery(read.delivery)}`;
		default:
			return plainOrdinary(read, state);
	}
}

// WARNING: a state comes from the receiver's runtime, never trusted: the result passes the operator-safe inline boundary (review F4).
export function plainReceiptState(state: string) {
	return inlinePlain(plainState(state));
}
