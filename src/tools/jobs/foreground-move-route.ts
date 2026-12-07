import { type MoveOutcome, type MoveRequest, moveForegroundCall } from "../../runtime/foreground-bash-calls.ts";
import type { CheckedLetter } from "../../runtime/letter-sender-bridge.ts";
import type { SendReceipt } from "../../runtime/message-sender.ts";
import { isMovingState, notMovedParts } from "../../runtime/receipt-state.ts";
import { type ChildStateRead, readChildStateSidecar } from "../../session/child-state-sidecar.ts";
import { takeMoveReceipt } from "../../session/inbox.ts";
import { isJsonObject, readJsonString } from "../../session/session-json.ts";
import type { SendResult } from "./job-message-route.ts";
import { inlinePlain } from "./jobs-plain-text.ts";
import { isForeground, type ListedJob, moveRoute } from "./jobs-tree.ts";

// WARNING: the same wait subagent_message gives a background move (src/runtime/background-ack.ts).
const RECEIPT_WAIT_MS = 10_000;

const RECEIPT_POLL_MS = 100;

export type MoveResult = SendResult & { jobId?: string };

export type MoveLetterSend = (
	letter: CheckedLetter,
	signal: AbortSignal | undefined,
) => Promise<{ receipt: SendReceipt }>;

export interface MoveDeps {
	letters: MoveLetterSend | undefined;
	signal?: AbortSignal;
	move?: (request: MoveRequest) => Promise<MoveOutcome>;
	readState?: (sessionFile: string) => ChildStateRead;
	receiptWait?: { timeoutMs: number; pollMs: number };
}

function notMoved(reason: string) {
	return { kind: "error", text: `Not moved: ${inlinePlain(reason)}` } satisfies MoveResult;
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

async function awaitMoveReceipt(inbox: string, letterId: string, deps: MoveDeps) {
	const wait = deps.receiptWait ?? { timeoutMs: RECEIPT_WAIT_MS, pollMs: RECEIPT_POLL_MS };
	const deadline = Date.now() + wait.timeoutMs;

	for (;;) {
		const receipt = takeMoveReceipt(inbox, letterId);

		if (receipt) return receipt;

		if (Date.now() >= deadline || deps.signal?.aborted) return undefined;
		// oxlint-disable-next-line no-await-in-loop -- Polling: each read follows the previous delay.
		await delay(wait.pollMs, deps.signal);
	}
}

async function moveOwn(
	job: ListedJob & { foreground: { callId: string; runId: number | undefined } },
	note: string,
	deps: MoveDeps,
) {
	const { runId, callId } = job.foreground;

	if (runId === undefined) return notMoved("the call's run is not known");
	const request: MoveRequest = { callId, runId, actor: { by: "operator" } };

	if (note !== "") request.note = note;
	const outcome = await (deps.move ?? moveForegroundCall)(request);

	if (!outcome.moved) return notMoved(outcome.reason);

	return {
		kind: "sent",
		text: `Moved to the background: job ${outcome.jobId}`,
		jobId: outcome.jobId,
	} satisfies MoveResult;
}

// WARNING: review F1: a background letter names no call, so the child moves its one running bash call. The row is checked against a fresh read of the state file first: the call must still run and be the only movable one.
function staleRow(job: ListedJob, name: string, sessionFile: string, deps: MoveDeps) {
	const read = (deps.readState ?? readChildStateSidecar)(sessionFile);

	if (read.kind !== "ok") return `${name}'s state file cannot be read`;
	const movable = read.state.runningTools.filter((tool) => tool.movable === true);

	if (!movable.some((tool) => tool.id === job.id)) return "that bash call is no longer running";

	if (movable.length > 1) return `${name} runs ${movable.length} bash calls; a move from here needs exactly one`;

	return undefined;
}

async function moveInChild(
	job: ListedJob,
	route: { to: string; name: string; inbox: string },
	note: string,
	deps: MoveDeps,
) {
	const name = inlinePlain(route.name);

	if (job.owner.kind !== "member") return notMoved("the row has no member");
	const stale = staleRow(job, name, job.owner.sessionFile, deps);

	if (stale !== undefined) return notMoved(stale);

	if (deps.letters === undefined) return notMoved("this session cannot message its subagents");
	const letter: CheckedLetter = { to: route.to, body: note, kind: "background", origin: "operator" };
	const { receipt } = await deps.letters(letter, deps.signal);

	if (receipt.verdict === "queued") return { kind: "queued", text: `Queued for ${name}` } satisfies MoveResult;

	if (receipt.verdict !== "accepted") return notMoved(receipt.text);
	const parts = notMovedParts(receipt.state);

	if (parts !== undefined) return notMoved(parts.reason);

	if (!isMovingState(receipt.state)) return notMoved(receipt.text);
	const moved = await awaitMoveReceipt(route.inbox, receipt.messageId, deps);

	if (moved === undefined || !isJsonObject(moved)) {
		return { kind: "error", text: `Not confirmed: ${name} reported no move within 10 s` } satisfies MoveResult;
	}

	if (moved.moved !== true) return notMoved(readJsonString(moved.reason) ?? "no reason given");
	const jobId = inlinePlain(readJsonString(moved.jobId) ?? "?");

	return { kind: "sent", text: `Moved ${name}'s call to the background: job ${jobId}`, jobId } satisfies MoveResult;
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
