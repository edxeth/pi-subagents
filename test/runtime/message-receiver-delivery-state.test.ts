import { type Receipt, listPendingLetters, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import { taskMessageSpend } from "../../src/runtime/observation-ledger.ts";
import { assert, describe, it, sleep } from "../support/index.ts";
import { letter, receiverHarness, waitFor } from "../support/message-receiver-harness.ts";
import { inputEvent } from "../tools/extension-events.ts";
import { receiverSdkSession } from "../support/receiver-sdk-session.ts";

/**
 * ADR 0006, "Delivery by receiver state", at Pi's own dispatch boundary: a
 * real Pi 1.4.0 session decides what each custom message the receiver sends
 * does. Pi's `isIdle` is false both while a run is active and while a manual
 * compaction runs, but only a run takes a steer; a `triggerTurn: true`
 * message during a compaction without a run starts a run (`_startRun`). And
 * a request must not restart a run the operator just stopped (Escape).
 */

/** Poll rounds of the receiver (20 ms each) during which a held letter must stay unclaimed. */
const HELD_WAIT_MS = 300;

async function receiptOf(inbox: string, id: string): Promise<Receipt | undefined> {
	let receipt: Receipt | undefined;
	await waitFor(() => (receipt = takeReceipt(inbox, id)) !== undefined, `the receipt of ${id}`);

	return receipt;
}

void describe("delivery while Pi is busy without a run, and after Escape (ADR 0006)", () => {
	void it("holds a note during a manual compaction and records it after, without a run", async (t) => {
		const h = await receiverSdkSession(t);
		await h.session.prompt("First step.");
		await h.session.prompt("Second step.");
		const runsBefore = h.runs;
		const compaction = h.holdCompaction();
		const compacting = h.session.compact();
		await compaction.entered;

		const note = letter({ body: "The schema moved to v2." });
		writeLetter(h.inbox, note);
		await sleep(HELD_WAIT_MS);

		assert.equal(h.runs, runsBefore, "a note starts no run during the compaction");
		assert.deepEqual(listPendingLetters(h.inbox).length, 1, "the letter waits in the inbox");

		compaction.release();
		await compacting;
		const receipt = await receiptOf(h.inbox, note.id);

		assert.deepEqual(receipt, { id: note.id, verdict: "accepted", detail: "idle; it reads this at its next turn" });
		assert.equal(h.runs, runsBefore, "recorded without a turn");
		assert.deepEqual(h.letterIdsInSession(), [note.id]);
	});

	void it("holds a request during a manual compaction, then wakes the session and spends a wake", async (t) => {
		const h = await receiverSdkSession(t);
		await h.session.prompt("First step.");
		await h.session.prompt("Second step.");
		const runsBefore = h.runs;
		const wakesBefore = taskMessageSpend().wakes;
		const compaction = h.holdCompaction();
		const compacting = h.session.compact();
		await compaction.entered;

		const request = letter({ kind: "request", body: "Run the migration now." });
		writeLetter(h.inbox, request);
		await sleep(HELD_WAIT_MS);

		assert.equal(h.runs, runsBefore, "no run starts while the compaction runs");

		compaction.release();
		await compacting;
		const receipt = await receiptOf(h.inbox, request.id);

		assert.deepEqual(receipt, { id: request.id, verdict: "accepted", detail: "idle; this request starts a turn" });
		await waitFor(() => h.runs === runsBefore + 1, "the wake");
		assert.equal(taskMessageSpend().wakes, wakesBefore + 1, "the wake counts against the budget");
		await h.session.waitForIdle();
	});

	void it("records a request after Escape without a run; the operator's next prompt makes requests wake again", async (t) => {
		const h = await receiverSdkSession(t);
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");
		// Escape: the TUI aborts the run (`agent_settled` reports `aborted: true`).
		await h.session.abort();
		await working;
		h.releaseReplies();
		const runsAfterStop = h.runs;

		const stopped = letter({ kind: "request", body: "Pick up the next file." });
		writeLetter(h.inbox, stopped);
		const stoppedReceipt = await receiptOf(h.inbox, stopped.id);
		await sleep(HELD_WAIT_MS);

		assert.deepEqual(stoppedReceipt, {
			id: stopped.id,
			verdict: "accepted",
			detail: "recorded without a turn because the session was stopped",
		});
		assert.equal(h.runs, runsAfterStop, "mail does not restart a run the operator stopped");
		assert.deepEqual(h.letterIdsInSession(), [stopped.id]);

		await h.session.prompt("Carry on.");
		const runsAfterPrompt = h.runs;
		const wake = letter({ kind: "request", body: "Also check the tests." });
		writeLetter(h.inbox, wake);
		const wakeReceipt = await receiptOf(h.inbox, wake.id);

		assert.deepEqual(wakeReceipt, { id: wake.id, verdict: "accepted", detail: "idle; this request starts a turn" });
		await waitFor(() => h.runs === runsAfterPrompt + 1, "the wake after the operator's prompt");
		await h.session.waitForIdle();
	});
});

// The stopped state lives in the receiver's versioned slot, so the runtime a `/reload` loads keeps it.
void describe("the stopped state across a reload, and what clears it", () => {
	void it("keeps a session stopped across /reload; extension input keeps it, operator input clears it", async () => {
		const first = receiverHarness();
		first.start();
		first.recorder.emit({ type: "agent_start" }, first.ctx);
		first.recorder.emit({ type: "agent_settled", aborted: true }, first.ctx);
		first.recorder.emit({ type: "session_shutdown", reason: "reload" }, first.ctx);

		const reloaded = receiverHarness();
		reloaded.recorder.emit({ type: "session_start", reason: "reload" }, reloaded.ctx);

		try {
			const afterReload = letter({ kind: "request", body: "First request." });
			writeLetter(reloaded.inbox, afterReload);
			assert.equal(
				(await receiptOf(reloaded.inbox, afterReload.id))?.detail,
				"recorded without a turn because the session was stopped",
			);

			// A prompt the runtime sends itself (`source: "extension"`) is not the operator.
			reloaded.recorder.emit(inputEvent(undefined, "extension"), reloaded.ctx);
			const afterNudge = letter({ kind: "request", body: "Second request." });
			writeLetter(reloaded.inbox, afterNudge);
			assert.equal(
				(await receiptOf(reloaded.inbox, afterNudge.id))?.detail,
				"recorded without a turn because the session was stopped",
			);
			assert.deepEqual(
				reloaded.recorder.sentMessages.map((sent) => sent.options),
				[{ triggerTurn: false }, { triggerTurn: false }],
			);

			reloaded.recorder.emit(inputEvent(undefined, "interactive"), reloaded.ctx);
			const afterOperator = letter({ kind: "request", body: "Third request." });
			writeLetter(reloaded.inbox, afterOperator);
			assert.equal((await receiptOf(reloaded.inbox, afterOperator.id))?.detail, "idle; this request starts a turn");
		} finally {
			reloaded.stop();
			first.stop();
		}
	});

	void it("a run that ends normally leaves the session awake for requests", async () => {
		const h = receiverHarness();
		h.start();

		try {
			h.recorder.emit({ type: "agent_start" }, h.ctx);
			h.recorder.emit({ type: "agent_settled", aborted: false }, h.ctx);
			const request = letter({ kind: "request" });
			writeLetter(h.inbox, request);
			assert.equal((await receiptOf(h.inbox, request.id))?.detail, "idle; this request starts a turn");
		} finally {
			h.stop();
		}
	});
});
