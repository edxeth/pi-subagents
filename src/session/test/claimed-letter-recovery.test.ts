import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { claimLetter, type Letter, listPendingLetters, type Receipt, takeReceipt, writeLetter } from "../inbox.ts";
import { createDeferred } from "../../../test/support/fixture-kit.ts";
import { assert, describe, it, sleep } from "../../../test/support/index.ts";
import { letter, waitFor } from "../../../test/support/message-receiver-harness.ts";
import { type ReceiverSdkSession, receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

/**
 * ADR 0006, "Transport", the Recover row, at Pi's own dispatch: a claimed
 * letter is deleted only once the receiver's session file records it, and it
 * is shown again when the session should hold it and does not. Every case ends
 * with exactly one recorded copy, in the session the model reads and in its
 * file. The sessions are real Pi `AgentSession`s (`receiver-sdk-session.ts`);
 * a crash keeps the disk as it was at that moment and resumes from the same
 * session file and inbox in a fresh receiver.
 */

/** Long enough that only turn and settle events, or a start, check the transcript. */
const NO_POLL_MS = 60_000;

/** Several poll rounds (20 ms each) of a receiver that polls. */
const POLL_ROUNDS_MS = 200;

function claimedLetters(inbox: string): string[] {
	const folder = join(inbox, "claimed");

	return existsSync(folder) ? readdirSync(folder) : [];
}

async function receiptOf(inbox: string, id: string): Promise<Receipt> {
	let receipt: Receipt | undefined;
	await waitFor(() => (receipt = takeReceipt(inbox, id)) !== undefined, `the receipt of ${id}`);
	assert.ok(receipt);

	return receipt;
}

function copiesOf(ids: string[], id: string): number {
	return ids.filter((each) => each === id).length;
}

/** Exactly one copy in the session and in its file, and the claimed letter gone. */
async function assertRecordedOnce(h: ReceiverSdkSession, sent: Letter): Promise<void> {
	assert.equal(copiesOf(h.letterIdsInSession(), sent.id), 1, "copies in the session");
	await waitFor(() => copiesOf(h.letterIdsInFile(), sent.id) === 1, "the record in the session file");
	await waitFor(() => claimedLetters(h.inbox).length === 0, "the claimed letter's deletion");
	assert.equal(copiesOf(h.letterIdsInFile(), sent.id), 1, "copies in the session file");
}

void describe("a receiver that stops between claim and deletion (crash)", () => {
	void it("stopped before injection: a resumed receiver shows the claimed letter once", async (t) => {
		const first = await receiverSdkSession(t, { persisted: true });
		await first.session.prompt("First step.");
		await first.crash();
		// What a crash right after the claim leaves: the letter in claimed/, nothing in the transcript.
		const sent = letter({ body: "Use the v2 schema." });
		writeLetter(first.inbox, sent);
		claimLetter(first.inbox, listPendingLetters(first.inbox)[0] ?? "");

		const resumed = await receiverSdkSession(t, { persisted: true, dir: first.dir });

		await assertRecordedOnce(resumed, sent);
		assert.equal(
			takeReceipt(resumed.inbox, sent.id),
			undefined,
			"the sender was answered at the claim; no new receipt",
		);
	});

	void it("stopped after injection, before recording (a queued steer): shown once after the resume", async (t) => {
		const first = await receiverSdkSession(t, { persisted: true });
		first.holdReplies();
		void first.session.prompt("Long task.");
		await waitFor(() => first.replies === 1, "the held reply");
		const sent = letter({ body: "Stop after the parser." });
		writeLetter(first.inbox, sent);
		assert.equal((await receiptOf(first.inbox, sent.id)).detail, "working", "steered into the run");
		assert.deepEqual(first.letterIdsInFile(), [], "the steer waits in Pi's queue");
		await first.crash();

		const resumed = await receiverSdkSession(t, { persisted: true, dir: first.dir });

		await assertRecordedOnce(resumed, sent);
	});

	void it("stopped after injection, before Pi wrote the session file: shown once after the resume", async (t) => {
		// Pi writes the file only once the session has a user or assistant message; the note is held in memory only.
		const first = await receiverSdkSession(t, { persisted: true });
		const sent = letter({ body: "Read the plan first." });
		writeLetter(first.inbox, sent);
		await receiptOf(first.inbox, sent.id);
		assert.deepEqual(first.letterIdsInSession(), [sent.id]);
		assert.equal(existsSync(first.sessionFile), false, "nothing on disk yet");
		await first.crash();

		const resumed = await receiverSdkSession(t, { persisted: true, dir: first.dir });
		await resumed.session.prompt("Go on.");

		await assertRecordedOnce(resumed, sent);
	});

	void it("stopped after recording, before deletion: a resumed receiver deletes it and shows nothing", async (t) => {
		const first = await receiverSdkSession(t, { persisted: true, pollIntervalMs: NO_POLL_MS });
		await first.session.prompt("First step.");
		const sent = letter({ body: "The API moved." });
		writeLetter(first.inbox, sent);
		await receiptOf(first.inbox, sent.id);
		assert.deepEqual(first.letterIdsInFile(), [sent.id], "recorded on disk");
		assert.equal(claimedLetters(first.inbox).length, 1, "not deleted yet");
		await first.crash();

		const resumed = await receiverSdkSession(t, { persisted: true, dir: first.dir });

		await assertRecordedOnce(resumed, sent);
	});
});

void describe("Escape while a letter waits in Pi's queue", () => {
	void it("records the cleared letter once after the stopped run, without a turn", async (t) => {
		const h = await receiverSdkSession(t, { persisted: true });
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");
		const sent = letter({ kind: "request", body: "Check the migration." });
		writeLetter(h.inbox, sent);
		assert.equal((await receiptOf(h.inbox, sent.id)).detail, "working");
		const runsBeforeEscape = h.runs;

		h.pressEscape();
		await working;
		h.releaseReplies();
		await sleep(POLL_ROUNDS_MS);

		assert.equal(h.runs, runsBeforeEscape, "mail does not restart the run the operator stopped");
		await assertRecordedOnce(h, sent);
	});

	void it("holds a letter that arrives after Escape until the run settles, then records it once", async (t) => {
		const agentEnd = { reached: createDeferred<void>(), release: createDeferred<void>() };

		// Another extension's agent_end handler: the stopped run has not settled while it runs.
		const slowAgentEnd: ExtensionFactory = (pi) => {
			pi.on("agent_end", async () => {
				agentEnd.reached.resolve();
				await agentEnd.release.promise;
			});
		};

		const h = await receiverSdkSession(t, { after: [slowAgentEnd] });
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");
		h.pressEscape();
		await agentEnd.reached.promise;

		const late = letter({ kind: "request", body: "One more thing." });
		writeLetter(h.inbox, late);
		await sleep(POLL_ROUNDS_MS);
		assert.equal(listPendingLetters(h.inbox).length, 1, "not steered into the stopped run");

		agentEnd.release.resolve();
		await working;
		h.releaseReplies();
		const receipt = await receiptOf(h.inbox, late.id);

		assert.equal(receipt.detail, "recorded without a turn because the session was stopped");
		assert.deepEqual(h.letterIdsInSession(), [late.id]);
		await h.session.prompt("Carry on.");
		assert.deepEqual(h.letterIdsInSession(), [late.id], "no queued copy lands in the next run");
	});

	void it("holds a letter that arrives between agent loops after Escape, then records it once", async (t) => {
		const boundary = { reached: createDeferred<void>(), release: createDeferred<void>() };
		let holdBoundary = true;

		// Another extension's agent_before_settle handler: the run is active, between its agent loops, with no signal.
		const slowBoundary: ExtensionFactory = (pi) => {
			pi.on("agent_before_settle", async () => {
				if (!holdBoundary) return undefined;
				holdBoundary = false;
				boundary.reached.resolve();
				await boundary.release.promise;

				return undefined;
			});
		};

		const h = await receiverSdkSession(t, { after: [slowBoundary] });
		const working = h.session.prompt("Short task.");
		await boundary.reached.promise;
		h.pressEscape();

		const late = letter({ body: "The branch moved." });
		writeLetter(h.inbox, late);
		await sleep(POLL_ROUNDS_MS);
		boundary.release.resolve();
		await working;
		await receiptOf(h.inbox, late.id);
		assert.deepEqual(h.letterIdsInSession(), [late.id]);

		await h.session.prompt("Carry on.");
		assert.deepEqual(h.letterIdsInSession(), [late.id], "no queued copy lands in the next run");
	});

	void it("outside the TUI, an abort keeps the queued steer: the next run records it, once", async (t) => {
		const h = await receiverSdkSession(t, { mode: "rpc" });
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");
		const sent = letter({ body: "Note for later." });
		writeLetter(h.inbox, sent);
		await receiptOf(h.inbox, sent.id);

		// RPC `abort`: Pi aborts the run and keeps its queues.
		await h.session.abort();
		await working;
		h.releaseReplies();
		await sleep(POLL_ROUNDS_MS);
		assert.deepEqual(h.letterIdsInSession(), [], "still in Pi's queue, not shown again");

		await h.session.prompt("Carry on.");
		assert.deepEqual(h.letterIdsInSession(), [sent.id]);
	});
});

void describe("/reload and the claimed letters (one consumer, no duplicate)", () => {
	void it("a letter written just before a reload is claimed once, by the reloaded receiver", async (t) => {
		const h = await receiverSdkSession(t, { persisted: true });
		await h.session.prompt("First step.");
		const consumerBefore = globalThis.piSubagentsMessageReceiverV1?.active;
		const sent = letter({ body: "Rebase first." });
		writeLetter(h.inbox, sent);

		await h.session.reload();

		assert.notEqual(globalThis.piSubagentsMessageReceiverV1?.active, consumerBefore, "the new runtime consumes");
		await receiptOf(h.inbox, sent.id);
		await sleep(POLL_ROUNDS_MS);
		await assertRecordedOnce(h, sent);
	});

	void it("a letter claimed and shown before a reload is not shown again after it", async (t) => {
		const h = await receiverSdkSession(t, { persisted: true, pollIntervalMs: NO_POLL_MS });
		await h.session.prompt("First step.");
		const sent = letter({ body: "Keep the old flag." });
		writeLetter(h.inbox, sent);
		await receiptOf(h.inbox, sent.id);
		assert.equal(claimedLetters(h.inbox).length, 1, "claimed, and not yet seen in the file by the receiver");

		await h.session.reload();
		await h.session.prompt("Next step.");

		await assertRecordedOnce(h, sent);
	});

	void it("a wake Pi deferred during agent_settled, then a /reload in that settle: its run records the letter once", async (t) => {
		const gate = { entered: createDeferred<void>(), release: createDeferred<void>() };
		let holdNextSettle = false;

		// Loaded after the receiver: the receiver has settled, so the request wakes, and Pi defers that run.
		const heldSettle: ExtensionFactory = (pi) => {
			pi.on("agent_settled", async () => {
				if (!holdNextSettle) return;
				holdNextSettle = false;
				gate.entered.resolve();
				await gate.release.promise;
			});
		};

		const h = await receiverSdkSession(t, { persisted: true, after: [heldSettle] });
		await h.session.prompt("First step.");
		holdNextSettle = true;
		const runsBeforeSecond = h.runs;
		const second = h.session.prompt("Second step.");
		await gate.entered.promise;
		const sent = letter({ kind: "request", body: "Run the checks." });
		writeLetter(h.inbox, sent);
		assert.equal((await receiptOf(h.inbox, sent.id)).detail, "idle; this request starts a turn");
		assert.equal(h.session.isStreaming || h.session.isCompacting, false, "the TUI would allow the reload");

		// The reload shutdown must leave this letter to the deferred run: it is not due before that run settles.
		await h.session.reload();
		gate.release.resolve();
		await second;
		await h.session.waitForIdle();
		await sleep(POLL_ROUNDS_MS);

		assert.equal(h.runs, runsBeforeSecond + 2, "the second run, then one wake");
		await assertRecordedOnce(h, sent);
	});

	void it("a letter cleared by Escape and claimed before a reload is recorded once", async (t) => {
		const h = await receiverSdkSession(t, { persisted: true });
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");
		const sent = letter({ body: "Watch the cache." });
		writeLetter(h.inbox, sent);
		await receiptOf(h.inbox, sent.id);
		h.pressEscape();
		await working;
		h.releaseReplies();

		await h.session.reload();
		await h.session.prompt("Next step.");

		await assertRecordedOnce(h, sent);
	});
});

/**
 * A request steered into a run, the run stopped by Escape while `order` puts an
 * extension whose `agent_settled` handler waits, and a `/reload` while it waits;
 * then the settle finishes. `replacedErrors` are the errors of the replaced
 * runtime's handlers, which Pi reports only to that runtime's listeners.
 */
async function escapeThenReloadDuringSettle(t: TestContext, order: "before" | "after", persisted: boolean) {
	const gate = { entered: createDeferred<void>(), release: createDeferred<void>() };
	let holdNextSettle = false;

	const heldSettle: ExtensionFactory = (pi) => {
		pi.on("agent_settled", async () => {
			if (!holdNextSettle) return;
			holdNextSettle = false;
			gate.entered.resolve();
			await gate.release.promise;
		});
	};

	const h = await receiverSdkSession(t, { persisted, [order]: [heldSettle] });
	h.holdReplies();
	const working = h.session.prompt("Long task.");
	await waitFor(() => h.replies === 1, "the held reply");
	const sent = letter({ kind: "request", body: "Undo the rename." });
	writeLetter(h.inbox, sent);
	assert.equal((await receiptOf(h.inbox, sent.id)).verdict, "accepted");
	const runsBeforeEscape = h.runs;

	holdNextSettle = true;
	h.pressEscape();
	await gate.entered.promise;
	// The TUI refuses `/reload` only while Pi streams or compacts (interactive-mode.js, the reload command).
	assert.equal(h.session.isStreaming || h.session.isCompacting, false, "the TUI would allow the reload");
	const replacedErrors: string[] = [];
	h.session.extensionRunner?.onError((error) => replacedErrors.push(error.error));
	await h.session.reload();
	gate.release.resolve();
	h.releaseReplies();
	await working;
	await sleep(POLL_ROUNDS_MS);

	return { h, sent, runsBeforeEscape, replacedErrors };
}

/**
 * The record check and another extension's handlers at the same events: Pi runs
 * an event's handlers in extension load order and awaits each, so timers (the
 * receiver's poll) run in between. A letter shown while `agent_settled` runs
 * starts its run only after every handler (Pi defers the wake), so a check that
 * ran first would see it missing. While an extension loaded before the
 * receiver holds the settle, the run has not settled for the receiver
 * (`unsettled-run.ts`), so the letter waits in the inbox and wakes the session
 * only after the receiver's own settle handler.
 */
for (const order of ["before", "after"] as const) {
	void describe(`another extension loaded ${order} the receiver`, () => {
		void it("a request claimed while agent_settled handlers run wakes once and is recorded once", async (t) => {
			let holdSettle = false;

			const slowSettle: ExtensionFactory = (pi) => {
				pi.on("agent_settled", async () => {
					if (holdSettle) await sleep(POLL_ROUNDS_MS);
				});
			};

			const h = await receiverSdkSession(t, { persisted: true, [order]: [slowSettle] });
			await h.session.prompt("First step.");
			holdSettle = true;
			const runsBeforeSecond = h.runs;
			const second = h.session.prompt("Second step.");
			const sent = letter({ kind: "request", body: "Run the checks." });
			// The run is over before the letter lands; its settle handlers are still running.
			await waitFor(() => !h.session.isStreaming, "the end of the second run");
			writeLetter(h.inbox, sent);
			await second;
			holdSettle = false;

			if (order === "after") {
				// Pi runs a wake deferred during agent_settled before the prompt that settled returns.
				assert.equal(h.runs, runsBeforeSecond + 2, "the second run, then the wake, before the settle ended");
			} else {
				// The receiver's run is unsettled while the earlier handler waits: no wake before its own settle.
				assert.equal(h.runs, runsBeforeSecond + 1, "only the second run while the receiver's run is unsettled");
			}

			assert.equal((await receiptOf(h.inbox, sent.id)).detail, "idle; this request starts a turn");
			await waitFor(() => h.runs === runsBeforeSecond + 2, "the wake");
			await h.session.waitForIdle();
			await sleep(POLL_ROUNDS_MS);

			assert.equal(h.runs, runsBeforeSecond + 2, "one wake");
			await assertRecordedOnce(h, sent);
		});

		void it("a letter cleared by Escape is recorded once while that extension's settle handler waits", async (t) => {
			const slowSettle: ExtensionFactory = (pi) => {
				pi.on("agent_settled", async () => {
					await sleep(POLL_ROUNDS_MS);
				});
			};

			const h = await receiverSdkSession(t, { persisted: true, [order]: [slowSettle] });
			h.holdReplies();
			const working = h.session.prompt("Long task.");
			await waitFor(() => h.replies === 1, "the held reply");
			const sent = letter({ kind: "request", body: "Undo the rename." });
			writeLetter(h.inbox, sent);
			await receiptOf(h.inbox, sent.id);
			const runsBeforeEscape = h.runs;

			h.pressEscape();
			await working;
			h.releaseReplies();
			await sleep(POLL_ROUNDS_MS);

			assert.equal(h.runs, runsBeforeEscape, "no new turn");
			await assertRecordedOnce(h, sent);
		});

		// Pi reports idle before it awaits the settle handlers, so the TUI allows `/reload` while one waits. The reload
		// replaces the receiver's runtime; Pi still runs the replaced runtime's handlers for that settle.
		void it("Escape, then a /reload while that extension's settle handler waits: recorded once, before the next prompt, without a run", async (t) => {
			const { h, sent, runsBeforeEscape, replacedErrors } = await escapeThenReloadDuringSettle(t, order, true);

			assert.deepEqual(replacedErrors, [], "the replaced runtime's late settle handler does nothing");
			assert.equal(h.runs, runsBeforeEscape, "no new run");
			assert.equal(h.replies, 1, "no model request after the Escape");
			await assertRecordedOnce(h, sent);
			assert.equal(takeReceipt(h.inbox, sent.id), undefined, "the sender was answered at the claim; no new receipt");

			await h.session.prompt("Next step.");
			assert.equal(copiesOf(h.letterIdsInSession(), sent.id), 1, "one copy after the operator's next prompt");
			assert.equal(copiesOf(h.letterIdsInFile(), sent.id), 1, "one copy in the file after the operator's next prompt");
		});

		// Without a file the letter stays tracked once the session holds it, so a replaced runtime's late settle handler
		// that checked it would read the session through its invalid context.
		void it("the same in a session without a file: held once, without a run, and the replaced runtime's late settle does nothing", async (t) => {
			const { h, sent, runsBeforeEscape, replacedErrors } = await escapeThenReloadDuringSettle(t, order, false);

			assert.deepEqual(replacedErrors, [], "the replaced runtime's late settle handler does nothing");
			assert.equal(h.runs, runsBeforeEscape, "no new run");
			assert.equal(copiesOf(h.letterIdsInSession(), sent.id), 1, "copies in the session");
			// ADR 0006, "Flow control": the sender's in-flight limit counts a claimed letter as unread, so a held one goes at
			// the first drain after the session holds it, whichever settle the reload interrupted.
			assert.equal(claimedLetters(h.inbox).length, 0, "a held letter is deleted once held");
		});

		void it("Escape while that extension holds the start of a wake run: the wake letter and a held one, once each", async (t) => {
			const runStart = { reached: createDeferred<void>(), release: createDeferred<void>() };
			let holdNextStart = false;

			const slowStart: ExtensionFactory = (pi) => {
				pi.on("before_agent_start", async () => {
					if (!holdNextStart) return;
					holdNextStart = false;
					runStart.reached.resolve();
					await runStart.release.promise;
				});
			};

			const h = await receiverSdkSession(t, { persisted: true, [order]: [slowStart] });
			await h.session.prompt("First step.");
			holdNextStart = true;
			const wake = letter({ kind: "request", body: "Start the deploy." });
			writeLetter(h.inbox, wake);
			assert.equal((await receiptOf(h.inbox, wake.id)).detail, "idle; this request starts a turn");
			await runStart.reached.promise;
			// Busy and starting a run, but no agent loop yet: this letter waits in the inbox.
			const held = letter({ body: "The deploy key rotated." });
			writeLetter(h.inbox, held);
			await sleep(POLL_ROUNDS_MS);
			assert.equal(listPendingLetters(h.inbox).length, 1, "no steer before the loop runs");

			h.pressEscape();
			runStart.release.resolve();
			await h.session.waitForIdle();
			assert.equal(
				(await receiptOf(h.inbox, held.id)).detail,
				"recorded without a turn because the session was stopped",
			);

			await assertRecordedOnce(h, wake);
			await assertRecordedOnce(h, held);
		});
	});
}
