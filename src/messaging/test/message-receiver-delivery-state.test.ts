import { type Receipt, listPendingLetters, takeReceipt, writeLetter } from "../inbox.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { letter, receiverHarness, waitFor } from "../../../test/support/message-receiver-harness.ts";
import { appendFileSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { recordedEntry } from "../../../test/support/message-receiver-harness.ts";
import { inputEvent } from "../../../test/support/extension-events.ts";
import { type ReceiverSdkSession, receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

const RECEIVER_PASSES = 3;

async function receiverPasses(h: ReceiverSdkSession) {
	const from = h.passes;
	await waitFor(() => h.passes >= from + RECEIVER_PASSES, "the receiver's next passes over the inbox");
}

async function receiptOf(inbox: string, id: string) {
	let receipt: Receipt | undefined;
	await waitFor(() => (receipt = takeReceipt(inbox, id)) !== undefined, `the receipt of ${id}`);

	return receipt satisfies Receipt | undefined;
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
		await receiverPasses(h);

		assert.equal(h.runs, runsBefore, "a note starts no run during the compaction");
		assert.deepEqual(listPendingLetters(h.inbox).length, 1, "the letter waits in the inbox");

		compaction.release();
		await compacting;
		const receipt = await receiptOf(h.inbox, note.id);

		assert.deepEqual(receipt, { id: note.id, verdict: "accepted", detail: "idle; it reads this at its next turn" });
		assert.equal(h.runs, runsBefore, "recorded without a turn");
		assert.deepEqual(h.letterIdsInSession(), [note.id]);
	});

	void it("holds a request during a manual compaction, then wakes the session", async (t) => {
		const h = await receiverSdkSession(t);
		await h.session.prompt("First step.");
		await h.session.prompt("Second step.");
		const runsBefore = h.runs;
		const compaction = h.holdCompaction();
		const compacting = h.session.compact();
		await compaction.entered;

		const request = letter({ kind: "request", body: "Run the migration now." });
		writeLetter(h.inbox, request);
		await receiverPasses(h);

		assert.equal(h.runs, runsBefore, "no run starts while the compaction runs");

		compaction.release();
		await compacting;
		const receipt = await receiptOf(h.inbox, request.id);

		assert.deepEqual(receipt, { id: request.id, verdict: "accepted", detail: "idle; this request starts a turn" });
		await waitFor(() => h.runs === runsBefore + 1, "the wake");
		await h.session.waitForIdle();
	});

	void it("records a request after Escape without a run; the operator's next prompt makes requests wake again", async (t) => {
		const h = await receiverSdkSession(t);
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");
		await h.session.abort();
		await working;
		h.releaseReplies();
		const runsAfterStop = h.runs;

		const stopped = letter({ kind: "request", body: "Pick up the next file." });
		writeLetter(h.inbox, stopped);
		const stoppedReceipt = await receiptOf(h.inbox, stopped.id);
		await receiverPasses(h);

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

	for (const reload of [false, true]) {
		void it(`records a request that arrives while an earlier settle handler of an Escaped run waits${reload ? ", across a /reload" : ""}, without a model request`, async (t) => {
			const h = await receiverSdkSession(t);
			h.holdReplies();
			const working = h.session.prompt("Long task.");
			await waitFor(() => h.replies === 1, "the held reply");
			const settle = h.holdSettle();
			const aborted = h.session.abort();
			await settle.entered;

			if (reload) {
				assert.equal(h.session.isStreaming || h.session.isCompacting, false, "the TUI would allow the reload");
				await h.session.reload();
			}

			const request = letter({ kind: "request", body: "Pick up the next file." });
			writeLetter(h.inbox, request);
			await receiverPasses(h);
			settle.release();
			h.releaseReplies();
			await aborted;
			await working;
			const receipt = await receiptOf(h.inbox, request.id);
			await receiverPasses(h);

			assert.equal(h.replies, 1, "mail does not restart a run the operator stopped");
			assert.deepEqual(receipt, {
				id: request.id,
				verdict: "accepted",
				detail: "recorded without a turn because the session was stopped",
			});
			assert.deepEqual(h.letterIdsInSession(), [request.id]);
		});
	}
});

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

function recordInSession(h: ReturnType<typeof receiverHarness>, letterId: string) {
	h.sessionManager.appendCustomMessageEntry("subagent_message", "envelope", true, { letterId });
}

void describe("when the receiver stops checking a claimed letter (ADR 0006, Recover)", () => {
	void it("shows a letter again after an aborted run lost it, and checks it until the session file records it", async () => {
		const h = receiverHarness({ persisted: true });
		h.start();

		try {
			h.setIdle(false);
			h.recorder.emit({ type: "agent_start" }, h.ctx);
			const steered = letter();
			writeLetter(h.inbox, steered);
			await receiptOf(h.inbox, steered.id);
			const claimed = join(h.inbox, "claimed", readdirSync(join(h.inbox, "claimed"))[0]);

			h.setIdle(true);
			h.recorder.emit({ type: "agent_settled", aborted: true }, h.ctx);
			assert.deepEqual(
				h.recorder.sentMessages.map((sent) => sent.options),
				[{ deliverAs: "steer", triggerTurn: true }, { triggerTurn: false }],
			);
			assert.deepEqual(h.recorder.sentMessages[1]?.message, h.recorder.sentMessages[0]?.message, "the same message");
			recordInSession(h, steered.id);

			for (const _ of [1, 2]) {
				h.recorder.emit({ type: "agent_start" }, h.ctx);
				h.recorder.emit({ type: "agent_settled", aborted: false }, h.ctx);
			}

			assert.equal(h.recorder.sentMessages.length, 2);
			assert.ok(existsSync(claimed), "kept until the file records it");

			appendFileSync(h.sessionFile, `${JSON.stringify(recordedEntry(steered.id))}\n`);
			h.recorder.emit({ type: "agent_settled", aborted: false }, h.ctx);
			assert.equal(existsSync(claimed), false);
		} finally {
			h.stop();
		}
	});

	void it("in a session without a file, stops checking a letter once the session holds it, and deletes it", async () => {
		const h = receiverHarness();
		h.start();

		try {
			const note = letter();
			writeLetter(h.inbox, note);
			await receiptOf(h.inbox, note.id);
			const claimed = join(h.inbox, "claimed", readdirSync(join(h.inbox, "claimed"))[0]);
			recordInSession(h, note.id);
			h.recorder.emit({ type: "agent_start" }, h.ctx);
			h.recorder.emit({ type: "agent_settled", aborted: false }, h.ctx);

			appendFileSync(h.sessionFile, `${JSON.stringify(recordedEntry(note.id))}\n`);
			h.recorder.emit({ type: "agent_start" }, h.ctx);
			h.recorder.emit({ type: "agent_settled", aborted: true }, h.ctx);
			assert.ok(!existsSync(claimed), "a held letter is deleted: the session cannot be resumed");
			assert.equal(h.recorder.sentMessages.length, 1);
		} finally {
			h.stop();
		}
	});

	void it("deletes a letter the transcript records", async () => {
		const h = receiverHarness({ persisted: true });
		h.start();

		try {
			const note = letter();
			writeLetter(h.inbox, note);
			await receiptOf(h.inbox, note.id);
			const claimed = join(h.inbox, "claimed", readdirSync(join(h.inbox, "claimed"))[0]);
			appendFileSync(h.sessionFile, `${JSON.stringify(recordedEntry(note.id))}\n`);
			h.recorder.emit({ type: "agent_start" }, h.ctx);
			h.recorder.emit({ type: "agent_settled", aborted: false }, h.ctx);
			assert.equal(existsSync(claimed), false);
		} finally {
			h.stop();
		}
	});
});
