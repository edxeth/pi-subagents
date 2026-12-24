import { type MoveOutcome, type MoveRequest, moveForegroundCall } from "../foreground-bash-calls.ts";
import type { CheckedLetter } from "../../messaging/letter-sender-bridge.ts";
import type { SendReceipt } from "../../messaging/message-sender.ts";
import type { ParentMessageSink } from "../../messaging/parent-delivery.ts";
import { isMovingState, notMovedParts } from "../../messaging/receipt-state.ts";
import { type ChildStateRead, readChildStateSidecar } from "../../child-state/child-state-sidecar.ts";
import { type MoveReceipt, takeMoveReceipt } from "../../messaging/inbox.ts";
import { type SendResult, steerOperatorNote } from "./job-message-route.ts";
import { inlinePlain } from "../../text/jobs-plain-text.ts";
import { type ForegroundCall, isForeground, type ListedJob, moveRoute } from "./jobs-tree.ts";

// WARNING: the same wait subagent_message gives a background move (src/messaging/background-ack.ts).
const RECEIPT_WAIT_MS = 10_000;

const RECEIPT_POLL_MS = 100;

export type MoveResult = SendResult & { jobId?: string };

export type MoveLetterSend = (
	letter: CheckedLetter,
	signal: AbortSignal | undefined,
) => Promise<{ receipt: SendReceipt }>;

export interface MoveDeps {
	letters: MoveLetterSend | undefined;
	// WARNING: the steer the overlay's m uses for this session's agent; a note with a move of this session's call goes there once, whole (review F6).
	sink?: ParentMessageSink;
	signal?: AbortSignal;
	move?: (request: MoveRequest) => Promise<MoveOutcome>;
	readState?: (sessionFile: string) => ChildStateRead;
	receiptWait?: { timeoutMs: number; pollMs: number };
}

function notMoved(reason: string) {
	return { kind: "error", text: `Not moved: ${inlinePlain(reason)}` } satisfies MoveResult;
}

// WARNING: after the letter went out, a failure says nothing about the move: it may have happened (review F5).
function notConfirmed(name: string, why: string) {
	return {
		kind: "error",
		text: `Not confirmed: ${inlinePlain(why)}; look for ${name}'s job before you move it again`,
	} satisfies MoveResult;
}

function delay(ms: number, signal: AbortSignal | undefined) {
	return new Promise<void>((resolve) => {
		const timer = setTimeout(done, ms);

		// WARNING: unref'd like the overlay's own timers: a wait never keeps a `pi -p` process alive.
		timer.unref();

		function done() {
			clearTimeout(timer);
			signal?.removeEventListener("abort", done);
			resolve();
		}

		signal?.addEventListener("abort", done, { once: true });
	});
}

type MoveRead =
	| { kind: "receipt"; receipt: Exclude<MoveReceipt, { kind: "unreadable" }> }
	| { kind: "none"; aborted: boolean }
	| { kind: "unreadable"; reason: string };

// WARNING: the letter went out before this wait: a receipt that cannot be read leaves the move unknown (review F5).
async function awaitMoveReceipt(inbox: string, letterId: string, deps: MoveDeps) {
	const wait = deps.receiptWait ?? { timeoutMs: RECEIPT_WAIT_MS, pollMs: RECEIPT_POLL_MS };
	const deadline = Date.now() + wait.timeoutMs;

	for (;;) {
		let receipt;

		try {
			receipt = takeMoveReceipt(inbox, letterId);
		} catch (error) {
			return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) } satisfies MoveRead;
		}

		if (receipt?.kind === "unreadable") return { kind: "unreadable", reason: receipt.reason } satisfies MoveRead;

		if (receipt) return { kind: "receipt", receipt } satisfies MoveRead;

		if (deps.signal?.aborted) return { kind: "none", aborted: true } satisfies MoveRead;

		if (Date.now() >= deadline) return { kind: "none", aborted: false } satisfies MoveRead;
		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(wait.pollMs, deps.signal);
	}
}

async function moveOwn(job: ListedJob & { foreground: ForegroundCall }, note: string, deps: MoveDeps) {
	const { runId, callId, invocation } = job.foreground;

	if (runId === undefined) return notMoved("the call's run is not known");

	if (note !== "" && deps.sink === undefined) return notMoved("this session cannot take the note");
	const request: MoveRequest = { callId, runId, invocation, actor: { by: "operator" } };

	if (note !== "") request.note = note;
	const outcome = await (deps.move ?? moveForegroundCall)(request);

	if (!outcome.moved) return notMoved(outcome.reason);
	const moved = { text: `Moved to the background: job ${outcome.jobId}`, jobId: outcome.jobId };

	if (note === "" || deps.sink === undefined) return { kind: "sent", ...moved } satisfies MoveResult;

	// WARNING: the move has happened: a failed steer is reported beside it, never as "Not moved".
	try {
		steerOperatorNote(
			deps.sink,
			{ id: outcome.jobId, text: note },
			`The operator, about job ${outcome.jobId} (your bash call ${callId}, moved to the background): ${note}`,
		);
	} catch (error) {
		const reason = inlinePlain(error instanceof Error ? error.message : String(error));

		return {
			kind: "error",
			text: `${moved.text}; the note was not delivered: ${reason}`,
			jobId: outcome.jobId,
		} satisfies MoveResult;
	}

	return { kind: "sent", ...moved } satisfies MoveResult;
}

// WARNING: review F1: the letter names the row's call (its target), so the child moves that call or nothing. The fresh read of the state file only saves a letter for a call already known to be gone.
function staleRow(job: ListedJob & { foreground: ForegroundCall }, name: string, sessionFile: string, deps: MoveDeps) {
	const read = (deps.readState ?? readChildStateSidecar)(sessionFile);

	if (read.kind !== "ok") return `${name}'s state file cannot be read`;

	const same = read.state.runningTools.some(
		(tool) => tool.id === job.foreground.callId && tool.movable === job.foreground.invocation,
	);

	return same ? undefined : "that bash call is no longer running";
}

async function moveInChild(
	job: ListedJob & { foreground: ForegroundCall },
	route: { to: string; name: string; inbox: string },
	note: string,
	deps: MoveDeps,
) {
	const name = inlinePlain(route.name);

	if (job.owner.kind !== "member") return notMoved("the row has no member");
	const stale = staleRow(job, name, job.owner.sessionFile, deps);

	if (stale !== undefined) return notMoved(stale);

	if (deps.letters === undefined) return notMoved("this session cannot message its subagents");

	const letter: CheckedLetter = {
		to: route.to,
		body: note,
		kind: "background",
		origin: "operator",
		target: { callId: job.foreground.callId, invocation: job.foreground.invocation },
	};

	let sent;

	try {
		sent = await deps.letters(letter, deps.signal);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		// WARNING: a refusal comes before the letter is written; any other failure may come after it went out.
		return reason.startsWith("Refused: ") ? notMoved(reason.slice("Refused: ".length)) : notConfirmed(name, reason);
	}

	const { receipt } = sent;

	if (receipt.verdict === "queued") return { kind: "queued", text: `Queued for ${name}` } satisfies MoveResult;

	if (receipt.verdict !== "accepted") return notMoved(receipt.text);
	const parts = notMovedParts(receipt.state);

	if (parts !== undefined) return notMoved(parts.reason);

	if (!isMovingState(receipt.state)) return notMoved(receipt.text);
	const read = await awaitMoveReceipt(route.inbox, receipt.messageId, deps);

	if (read.kind === "none") {
		return notConfirmed(
			name,
			read.aborted ? `the wait stopped before ${name} reported a move` : `${name} reported no move within 10 s`,
		);
	}

	if (read.kind === "unreadable") return notConfirmed(name, `its move receipt could not be read: ${read.reason}`);
	const moved = read.receipt;

	if (moved.kind === "not moved") return notMoved(moved.reason);
	const jobId = inlinePlain(moved.jobId);

	// WARNING: the user's decision: a subagent's moved job cannot be stopped from here; without exec_command the subagent cannot stop it either. That fact leads the line, so a clipped two-row result still shows it (review F12).
	const text = moved.stoppable
		? `Moved ${name}'s call to the background: job ${jobId}`
		: `Moved, cannot be stopped: job ${jobId} of ${name}, which has no exec_command; it ends by itself, at its own timeout, or with ${name}`;

	return { kind: "sent", text, jobId } satisfies MoveResult;
}

// WARNING: every failure of the route, the registry, the state file or the sender becomes a "Not moved" result: the overlay keeps the draft.
export async function moveForegroundRow(job: ListedJob, note: string, deps: MoveDeps) {
	try {
		const route = moveRoute(job);

		if (route.kind === "none" || !isForeground(job))
			return notMoved(route.kind === "none" ? route.reason : "not a call");

		return route.kind === "own" ? await moveOwn(job, note, deps) : await moveInChild(job, route, note, deps);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		return notMoved(reason.replace(/^Refused: /, ""));
	}
}
