import { type ClaimedLetter, deleteClaimedLetter, type Letter, type MoveTarget, writeMoveReceipt } from "./inbox.ts";
import { commandPreview } from "../panel/command-preview.ts";
import { formatElapsedSince } from "../text/elapsed-format.ts";
import {
	type ForegroundBashCall,
	listForegroundCalls,
	type MoveOutcome,
	moveForegroundCall,
	moveUnavailableReason,
	registrationsSoFar,
} from "../jobs/foreground-bash-calls.ts";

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

// WARNING: a letter that names the call its sender saw moves that call or nothing, never another one (review F1, F3): a later call that reuses the id has another invocation nonce.
function planTargetedMove(runActive: boolean, target: MoveTarget) {
	if (!runActive) return { reason: "it was not running a call" } satisfies Plan;
	const unavailable = moveUnavailableReason();

	if (unavailable !== undefined) return { reason: unavailable } satisfies Plan;

	const call = listForegroundCalls().find(
		(candidate) => candidate.callId === target.callId && candidate.invocation === target.invocation,
	);

	return call ? ({ call } satisfies Plan) : ({ reason: STALE_TARGET } satisfies Plan);
}

// WARNING: per letter file, the registrations this process had made when the receiver first listed it; a call registered later cannot be the one the sender saw, whatever the clocks say (review F3).
export function letterSightings() {
	const seen = new Map<string, number>();

	return {
		see(names: readonly string[]) {
			const listed = new Set(names);

			for (const name of seen.keys()) if (!listed.has(name)) seen.delete(name);

			for (const name of names) if (!seen.has(name)) seen.set(name, registrationsSoFar());
		},
		registrationsAt: (name: string) => seen.get(name),
	};
}

function startedBefore(call: ForegroundBashCall, sentAt: number, registrationsAtSight: number | undefined) {
	return registrationsAtSight !== undefined && call.registration <= registrationsAtSight && call.startedAt < sentAt;
}

// WARNING: a letter without a target moves only a call that ran when it was sent: started strictly before its send time (this machine's clock) and registered before the letter was first seen, so a clock stepped back cannot admit a call that started after the letter arrived (review F3).
export function planBackgroundMove(
	runActive: boolean,
	busy: string,
	letter: Pick<Letter, "target" | "sentAt">,
	registrationsAtSight: number | undefined,
	now = Date.now(),
) {
	if (letter.target !== undefined) return planTargetedMove(runActive, letter.target);
	const calls = listForegroundCalls();
	const [only] = calls;

	if (!runActive || moveUnavailableReason() !== undefined || calls.length !== 1 || !only) {
		return { reason: reasonNotToMove(runActive, busy, calls, now) } satisfies Plan;
	}

	const plan: Plan = startedBefore(only, letter.sentAt, registrationsAtSight) ? { call: only } : { reason: LATER_CALL };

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

	const request = { callId: call.callId, runId: call.runId, invocation: call.invocation, actor, note: letter.body };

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
