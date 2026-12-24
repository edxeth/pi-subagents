import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { interruptPending } from "../run-interrupt.ts";
import { type Receipt, takeReceipt, writeLetter } from "../inbox.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { letter, waitFor } from "../../../test/support/message-receiver-harness.ts";
import { receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

async function receiptOf(inbox: string, id: string) {
	let receipt: Receipt | undefined;
	await waitFor(() => (receipt = takeReceipt(inbox, id)) !== undefined, `the receipt of ${id}`);

	return receipt satisfies Receipt | undefined;
}

void describe("the child's receiver acts on an interrupt by its state (plan section 4)", () => {
	void it("delivers an interrupt to an idle child as a waking request, without an abort", async (t) => {
		const h = await receiverSdkSession(t);
		await h.session.prompt("First step.");
		const runsBefore = h.runs;

		const interrupt = letter({ kind: "interrupt", body: "Check the lint output." });
		writeLetter(h.inbox, interrupt);
		const receipt = await receiptOf(h.inbox, interrupt.id);

		assert.deepEqual(receipt, { id: interrupt.id, verdict: "accepted", detail: "idle; this request starts a turn" });
		await waitFor(() => h.runs === runsBefore + 1, "the wake");
		await h.session.waitForIdle();
		assert.equal(interruptPending(), false, "an idle child never gets the pending fact");
		assert.deepEqual(h.letterIdsInSession(), [interrupt.id]);
	});

	void it("stops a running model request and starts the next run with the message; later mail is not held as after Escape", async (t) => {
		const h = await receiverSdkSession(t);
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");

		const interrupt = letter({ kind: "interrupt", body: "Check the lint output." });
		writeLetter(h.inbox, interrupt);
		const receipt = await receiptOf(h.inbox, interrupt.id);
		assert.match(receipt?.detail ?? "", /^stopping its run to read this/);

		await waitFor(() => h.runs === 2 && h.replies === 2, "the run the interrupt started");
		h.releaseReplies();
		await working;
		await h.session.waitForIdle();
		assert.deepEqual(h.letterIdsInSession(), [interrupt.id]);

		const request = letter({ kind: "request", body: "Also check the tests." });
		writeLetter(h.inbox, request);
		const requestReceipt = await receiptOf(h.inbox, request.id);

		assert.deepEqual(requestReceipt, {
			id: request.id,
			verdict: "accepted",
			detail: "idle; this request starts a turn",
		});
		await waitFor(() => h.runs === 3, "the wake after the interrupted run");
		await h.session.waitForIdle();
	});

	void it("delivers the message and raises no extension error when the acknowledgement file cannot be written", async (t) => {
		const h = await receiverSdkSession(t);
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");

		const interrupt = letter({ kind: "interrupt", body: "Check the lint output." });
		mkdirSync(join(h.inbox, "receipts", `${interrupt.id}.resumed.json`, "occupied"), { recursive: true });
		writeLetter(h.inbox, interrupt);
		await receiptOf(h.inbox, interrupt.id);

		await waitFor(() => h.runs === 2 && h.replies === 2, "the run the interrupt started");
		h.releaseReplies();
		await working;
		await h.session.waitForIdle();
		assert.deepEqual(h.letterIdsInSession(), [interrupt.id]);
		assert.equal(interruptPending(), false, "the delivered interrupt is consumed");
	});

	void it("treats the operator's Escape after an interrupt as Escape", async (t) => {
		const h = await receiverSdkSession(t);
		h.holdReplies();
		const working = h.session.prompt("Long task.");
		await waitFor(() => h.replies === 1, "the held reply");

		const interrupt = letter({ kind: "interrupt", body: "Check the lint output." });
		writeLetter(h.inbox, interrupt);
		await receiptOf(h.inbox, interrupt.id);
		await waitFor(() => h.runs === 2 && h.replies === 2, "the run the interrupt started");

		h.pressEscape();
		await waitFor(() => h.session.isIdle, "the stop");
		h.releaseReplies();
		await working;
		const runsAfterStop = h.runs;

		const request = letter({ kind: "request", body: "Pick up the next file." });
		writeLetter(h.inbox, request);
		const receipt = await receiptOf(h.inbox, request.id);

		assert.deepEqual(receipt, {
			id: request.id,
			verdict: "accepted",
			detail: "recorded without a turn because the session was stopped",
		});
		assert.equal(h.runs, runsAfterStop, "mail does not restart a run the operator stopped");
	});
});
