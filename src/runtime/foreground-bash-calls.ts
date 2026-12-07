export type MoveActor = { by: "parent"; parent: string } | { by: "operator" };

export interface MoveRequest {
	callId: string;
	runId: number;
	// WARNING: the call's start the mover saw: a call that reuses the id in the same run is another invocation (review F3).
	startedAt?: number;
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
}

export interface MoveCommitter {
	prepare(): Promise<void>;
	commit(request: MoveRequest): MoveOutcome;
}

interface Entry extends ForegroundBashCall {
	committer: MoveCommitter;
}

interface ForegroundBashSlot {
	calls: Map<string, Entry>;
	runId: number;
	unavailable: string | undefined;
	refusal: string | undefined;
	closed: boolean;
	listeners: Set<() => void>;
}

declare global {
	var piSubagentsForegroundBashV1: ForegroundBashSlot | undefined;
}

const NOT_OWNED = "pi-subagents does not run this session's bash";

function slot() {
	return (globalThis.piSubagentsForegroundBashV1 ??= {
		calls: new Map(),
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

export function registerForegroundCall(call: ForegroundBashCall, committer: MoveCommitter) {
	const current = slot();
	const entry: Entry = { ...call, committer };

	current.calls.set(call.callId, entry);
	notify();

	return () => {
		if (current.calls.get(call.callId) !== entry) return;
		current.calls.delete(call.callId);
		notify();
	};
}

function shown({ callId, runId, command, startedAt, parentId }: ForegroundBashCall) {
	return { callId, runId, command, startedAt, parentId } satisfies ForegroundBashCall;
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

// WARNING: the state file's movable marker (review item 7): only calls a move can reach now, so none while moves are unavailable or refused.
export function movableCallIds() {
	if (moveUnavailableReason() !== undefined) return new Set<string>();

	return new Set(listForegroundCalls().map((call) => call.callId));
}

type Target = { entry: Entry; reason?: undefined } | { entry?: undefined; reason: string };

function targetOf(request: MoveRequest) {
	const current = slot();
	const entry = current.calls.get(request.callId);

	const sameStart = request.startedAt === undefined || entry?.startedAt === request.startedAt;

	if (!entry || entry.runId !== request.runId || current.runId !== request.runId || !sameStart) {
		return { reason: "that bash call is no longer running" } satisfies Target;
	}

	return { entry } satisfies Target;
}

// WARNING: the commit is synchronous and checks the call again after the only await, the load of the adoption code.
export async function moveForegroundCall(request: MoveRequest) {
	const unavailableBefore = moveUnavailableReason();

	if (unavailableBefore !== undefined) return { moved: false, reason: unavailableBefore } satisfies MoveOutcome;
	const target: Target = targetOf(request);

	if (target.entry === undefined) return { moved: false, reason: target.reason } satisfies MoveOutcome;

	try {
		await target.entry.committer.prepare();
	} catch (error) {
		return {
			moved: false,
			reason: `the move code could not be loaded: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies MoveOutcome;
	}

	const unavailable = moveUnavailableReason();

	if (unavailable !== undefined) return { moved: false, reason: unavailable } satisfies MoveOutcome;
	const found: Target = targetOf(request);

	if (found.entry === undefined) return { moved: false, reason: found.reason } satisfies MoveOutcome;

	return found.entry.committer.commit(request);
}

export function resetForegroundBashForTest() {
	globalThis.piSubagentsForegroundBashV1 = undefined;
}
