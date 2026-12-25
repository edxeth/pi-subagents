import { type MoveRequest, moveForegroundCall } from "../../child-state/foreground-bash-calls.ts";
import type { ParentMessageSink } from "../../messaging/parent-delivery.ts";
import { readReceiptState } from "../../messaging/receipt-state.ts";
import { type ChildStateRead, readChildStateSidecar } from "../../child-state/child-state-sidecar.ts";
import { awaitMoveReceipt } from "../../messaging/background-ack.ts";
import { ACK_WAIT_MS } from "../../messaging/receipt-wait.ts";
import { type JobLetterSend, sendJobLetter, type SendResult, steerOperatorNote } from "./job-message-route.ts";
import { inlinePlain } from "../../text/jobs-plain-text.ts";
import { type ForegroundCall, isForeground, type ListedJob, type MemberOwner, moveRoute } from "./jobs-tree.ts";

const MS_PER_SECOND = 1000;

export type MoveResult = SendResult & { jobId?: string };

export interface MoveDeps {
	letters: JobLetterSend | undefined;
	// WARNING: the steer the overlay's m uses for this session's agent; a note with a move of this session's call goes there once, whole (review F6).
	sink?: ParentMessageSink;
	signal?: AbortSignal;
	readState?: (sessionFile: string) => ChildStateRead;
	receiptTimeoutMs?: number;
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

type ForegroundRow = ListedJob & { foreground: ForegroundCall };

async function moveOwn(job: ForegroundRow, note: string, deps: MoveDeps) {
	const { runId, callId, invocation } = job.foreground;

	if (runId === undefined) return notMoved("the call's run is not known");

	if (note !== "" && deps.sink === undefined) return notMoved("this session cannot take the note");
	const request: MoveRequest = { callId, runId, invocation, actor: { by: "operator" } };

	if (note !== "") request.note = note;
	const outcome = await moveForegroundCall(request);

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
function staleRow(job: ForegroundRow, member: MemberOwner, deps: MoveDeps) {
	const read = (deps.readState ?? readChildStateSidecar)(member.sessionFile);

	if (read.kind !== "ok") return `${inlinePlain(member.name)}'s state file cannot be read`;

	const same = read.state.runningTools.some(
		(tool) => tool.id === job.foreground.callId && tool.movable === job.foreground.invocation,
	);

	return same ? undefined : "that bash call is no longer running";
}

async function moveInChild(job: ForegroundRow, member: MemberOwner, note: string, deps: MoveDeps) {
	const name = inlinePlain(member.name);
	const stale = staleRow(job, member, deps);

	if (stale !== undefined) return notMoved(stale);

	if (deps.letters === undefined) return notMoved("this session cannot message its subagents");

	const sent = await sendJobLetter(
		deps.letters,
		{
			to: member.memberId,
			body: note,
			kind: "background",
			origin: "operator",
			target: { callId: job.foreground.callId, invocation: job.foreground.invocation },
		},
		deps.signal,
	);

	if (sent.kind === "refused") return notMoved(sent.reason);

	if (sent.kind === "failed") return notConfirmed(name, sent.reason);

	const { receipt } = sent;

	if (receipt.verdict === "queued") return { kind: "queued", text: `Queued for ${name}` } satisfies MoveResult;

	if (receipt.verdict !== "accepted") return notMoved(receipt.text);
	const state = readReceiptState(receipt.state);

	if (state.kind === "not-moved") return notMoved(state.reason);

	if (state.kind !== "moving") return notMoved(receipt.text);

	// WARNING: closing the overlay aborts this wait (JobsOverlay.close), so its timer never outlives the overlay.
	const moved = await awaitMoveReceipt(member.inbox, receipt.messageId, {
		timeoutMs: deps.receiptTimeoutMs,
		signal: deps.signal,
	});

	if (moved === undefined) {
		return notConfirmed(
			name,
			deps.signal?.aborted
				? `the wait stopped before ${name} reported a move`
				: `${name} reported no move within ${ACK_WAIT_MS / MS_PER_SECOND} s`,
		);
	}

	if (moved.kind === "unreadable") return notConfirmed(name, `its move receipt could not be read: ${moved.reason}`);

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
		if (!isForeground(job)) return notMoved("only a foreground bash call can be moved");
		const route = moveRoute(job.owner);

		if (route.kind === "none") return notMoved(route.reason);

		return route.kind === "own" ? await moveOwn(job, note, deps) : await moveInChild(job, route.member, note, deps);
	} catch (error) {
		return notMoved(error instanceof Error ? error.message : String(error));
	}
}
