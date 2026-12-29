import { randomBytes } from "node:crypto";
import { INVOCATION_BYTES } from "./recorded-ids.ts";

export type MoveActor =
	| { by: "parent"; parent: string }
	| { by: "operator" }
	| { by: "runtime"; idleLimitSeconds: number };

export interface MoveRequest {
	callId: string;
	runId: number;
	// WARNING: the random nonce of the invocation the mover saw: a call that reuses the id is another invocation, with another nonce (review F3).
	invocation: string;
	actor: MoveActor;
	note?: string;
}

export interface MovedCall {
	moved: true;
	callId: string;
	jobId: string;
	command: string;
	ranMs: number;
	logPath: string;
	nested: boolean;
	otherCalls: string[];
	stoppable: boolean;
}

export type MoveOutcome = MovedCall | { moved: false; reason: string };

export interface ForegroundBashCall {
	callId: string;
	runId: number;
	command: string;
	startedAt: number;
	parentId: string | undefined;
	invocation: string;
	// WARNING: the registration order of this process, never a clock: a call registered after a letter was first seen is not one its sender saw (review F3).
	registration: number;
}

export type ForegroundCallFacts = Omit<ForegroundBashCall, "invocation" | "registration">;

// WARNING: the commit it resolves to is synchronous: the registry checks the call again after this only await and then commits in the same step.
export type PrepareMove = () => Promise<(request: MoveRequest) => MoveOutcome>;

interface Entry extends ForegroundBashCall {
	prepareMove: PrepareMove;
}

interface ForegroundBashSlot {
	calls: Map<string, Entry>;
	runId: number;
	unavailable: string | undefined;
	refusal: string | undefined;
	closed: boolean;
	listeners: Set<() => void>;
	registrations: number;
}

declare global {
	var piSubagentsForegroundBashV3: ForegroundBashSlot | undefined;
}

const NOT_OWNED = "pi-subagents does not run this session's bash";

function slot() {
	return (globalThis.piSubagentsForegroundBashV3 ??= {
		calls: new Map(),
		registrations: 0,
		runId: 0,
		unavailable: NOT_OWNED,
		refusal: undefined,
		closed: false,
		listeners: new Set(),
	});
}

function notify() {
	for (const listener of slot().listeners) {
		try {
			listener();
		} catch (error) {
			console.error(`[pi-subagents] a foreground bash listener failed: ${String(error)}`);
		}
	}
}

export function noteRunStart() {
	slot().runId += 1;
}

export function currentRunId() {
	return slot().runId;
}

// WARNING: undefined means pi-subagents' own bash is in effect; any text says why no call can be moved.
export function setBashUnavailable(reason: string | undefined) {
	slot().unavailable = reason;
	notify();
}

export function setMoveRefusal(reason: string | undefined) {
	slot().refusal = reason;
	notify();
}

export function closeBashMoves() {
	slot().closed = true;
}

export function reopenBashMoves() {
	slot().closed = false;
}

export function moveUnavailableReason() {
	const current = slot();

	if (current.closed) return "this session is ending and stops its background jobs";

	return current.unavailable ?? current.refusal;
}

export function registerForegroundCall(call: ForegroundCallFacts, prepareMove: PrepareMove) {
	const current = slot();

	current.registrations += 1;

	const entry: Entry = {
		...call,
		invocation: randomBytes(INVOCATION_BYTES).toString("hex"),
		registration: current.registrations,
		prepareMove,
	};

	current.calls.set(call.callId, entry);
	notify();

	return () => {
		if (current.calls.get(call.callId) !== entry) return;
		current.calls.delete(call.callId);
		notify();
	};
}

function shown({ callId, runId, command, startedAt, parentId, invocation, registration }: ForegroundBashCall) {
	return { callId, runId, command, startedAt, parentId, invocation, registration } satisfies ForegroundBashCall;
}

// WARNING: the registrations so far; a receiver keeps this count from the moment it first saw a letter.
export function registrationsSoFar() {
	return slot().registrations;
}

export function listForegroundCalls() {
	const current = slot();

	return [...current.calls.values()]
		.filter((entry) => entry.runId === current.runId)
		.toSorted((a, b) => a.startedAt - b.startedAt)
		.map(shown);
}

// WARNING: the listener runs on every registration, end and availability change, inside the wrapper's call: it must not throw or block.
export function subscribeForegroundCalls(listener: () => void) {
	const { listeners } = slot();

	listeners.add(listener);

	return () => {
		listeners.delete(listener);
	};
}

// WARNING: the state file's movable marker (review item 7), the invocation nonce per call id: only calls a move can reach now, so none while moves are unavailable or refused.
export function movableInvocations() {
	if (moveUnavailableReason() !== undefined) return new Map<string, string>();

	return new Map(listForegroundCalls().map((call) => [call.callId, call.invocation]));
}

type Target = { entry: Entry; reason?: undefined } | { entry?: undefined; reason: string };

const NO_LONGER_RUNNING = "that bash call is no longer running";

function targetOf(request: MoveRequest) {
	const current = slot();
	const entry = current.calls.get(request.callId);

	if (!entry || entry.runId !== request.runId || current.runId !== request.runId) {
		return { reason: NO_LONGER_RUNNING } satisfies Target;
	}

	return entry.invocation === request.invocation
		? ({ entry } satisfies Target)
		: ({ reason: NO_LONGER_RUNNING } satisfies Target);
}

// WARNING: the entry found before the await must still be the registered one: a call that reused the id meanwhile is another entry (review F3).
function stillRegistered(entry: Entry) {
	const current = slot();

	return current.calls.get(entry.callId) === entry && current.runId === entry.runId;
}

export async function moveForegroundCall(request: MoveRequest) {
	const unavailableBefore = moveUnavailableReason();

	if (unavailableBefore !== undefined) return { moved: false, reason: unavailableBefore } satisfies MoveOutcome;
	const target: Target = targetOf(request);

	if (target.entry === undefined) return { moved: false, reason: target.reason } satisfies MoveOutcome;

	let commit: Awaited<ReturnType<PrepareMove>>;

	try {
		commit = await target.entry.prepareMove();
	} catch (error) {
		return {
			moved: false,
			reason: `the move code could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies MoveOutcome;
	}

	const unavailable = moveUnavailableReason();

	if (unavailable !== undefined) return { moved: false, reason: unavailable } satisfies MoveOutcome;

	if (!stillRegistered(target.entry)) return { moved: false, reason: NO_LONGER_RUNNING } satisfies MoveOutcome;

	return commit(request);
}
