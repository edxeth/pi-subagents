import {
	type ClaimedLetter,
	deleteClaimedLetter,
	type Letter,
	type MoveTarget,
	writeMoveReceipt,
} from "../session/inbox.ts";
import { commandPreview } from "./command-preview.ts";
import { formatElapsedSince } from "./elapsed-format.ts";
import {
	type ForegroundBashCall,
	listForegroundCalls,
	type MoveOutcome,
	moveForegroundCall,
	moveUnavailableReason,
} from "./foreground-bash-calls.ts";

const COMMAND_CHARS = 120;

type Plan = { call: ForegroundBashCall } | { reason: string };

function shortCommand(command: string) {
	return commandPreview(command, COMMAND_CHARS);
}

// WARNING: a letter moves the one running foreground bash call of the current run; with none or several it moves nothing (ADR 0011).
function reasonNotToMove(runActive: boolean, busy: string, calls: ForegroundBashCall[], now: number) {
	if (!runActive) return "it was not running a call";
	const unavailable = moveUnavailableReason();

	if (unavailable !== undefined) return unavailable;

	if (calls.length === 0) return `no bash call of its run is running (${busy})`;
	const listed = calls.map((call) => `${shortCommand(call.command)} (${formatElapsedSince(call.startedAt, now)})`);

	return `${calls.length} bash calls run: ${listed.join(", ")}`;
}

const STALE_TARGET = "that bash call is no longer running";

const LATER_CALL = "the bash call that runs now started after the letter was sent";

// WARNING: the start this session's state file recorded for a call; the overlay's target names that start, never the wrapper's own.
export type RecordedCallStart = (callId: string) => number | undefined;

// WARNING: a letter that names the call its sender saw moves that call or nothing, never another one (review F1, F3): a later call that reuses the id has another recorded start.
function planTargetedMove(runActive: boolean, target: MoveTarget, recordedStart: RecordedCallStart) {
	if (!runActive) return { reason: "it was not running a call" } satisfies Plan;
	const unavailable = moveUnavailableReason();

	if (unavailable !== undefined) return { reason: unavailable } satisfies Plan;

	const call = listForegroundCalls().find(
		(candidate) =>
			candidate.callId === target.callId &&
			(target.runId === undefined || candidate.runId === target.runId) &&
			(target.startedAt === undefined || recordedStart(candidate.callId) === target.startedAt),
	);

	return call ? ({ call } satisfies Plan) : ({ reason: STALE_TARGET } satisfies Plan);
}

// WARNING: a letter without a target moves only a call that already ran when it was sent: both times come from this machine's clock (review F3).
export function planBackgroundMove(
	runActive: boolean,
	busy: string,
	letter: Pick<Letter, "target" | "sentAt">,
	recordedStart: RecordedCallStart,
	now = Date.now(),
) {
	if (letter.target !== undefined) return planTargetedMove(runActive, letter.target, recordedStart);
	const calls = listForegroundCalls();
	const [only] = calls;

	if (!runActive || moveUnavailableReason() !== undefined || calls.length !== 1 || !only) {
		return { reason: reasonNotToMove(runActive, busy, calls, now) } satisfies Plan;
	}

	const plan: Plan = only.startedAt > letter.sentAt ? { reason: LATER_CALL } : { call: only };

	return plan;
}

function receiptOf(outcome: MoveOutcome) {
	if (!outcome.moved) return { moved: false, reason: outcome.reason };

	return {
		moved: true,
		callId: outcome.callId,
		jobId: outcome.jobId,
		command: outcome.command,
		ranMs: outcome.ranMs,
		nested: outcome.nested,
		otherCalls: outcome.otherCalls,
		stoppable: outcome.stoppable,
	};
}

// WARNING: the move receipt is written once per letter and the move is never replayed; the note reaches the model only as the ordinary letter.
export function startBackgroundMove(inbox: string, letter: Letter, call: ForegroundBashCall, parent: string) {
	const actor = letter.origin === "operator" ? { by: "operator" as const } : { by: "parent" as const, parent };

	const request = { callId: call.callId, runId: call.runId, startedAt: call.startedAt, actor, note: letter.body };

	void moveForegroundCall(request)
		.then((outcome) => writeMoveReceipt(inbox, letter.id, receiptOf(outcome)))
		.catch((error) => {
			const reason = error instanceof Error ? error.message : JSON.stringify(error);

			console.error(`pi-subagents: the background move of ${letter.id} failed: ${reason}`);
		});
}

export function dropSilentLetter(claimed: ClaimedLetter) {
	deleteClaimedLetter(claimed.path);
}
