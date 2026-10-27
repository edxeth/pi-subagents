import { questionLog } from "../../src/runtime/question-sender.ts";
import { assert, describe, it } from "../support/index.ts";

/**
 * What the metadata log records for a child's question (ADR 0006, "Metadata
 * log" holds every message; orchestrator decision for ticket 12 after the
 * ticket 08 merge): the verdict of the receipt when a letter was written, and
 * `declined` with the detail "no running parent process" when the parent has
 * no running process and no letter was written.
 */

const ID = "m-1a2b3c4d";

void describe("the metadata log entry of a question", () => {
	void it("is the receipt's verdict on the live path", () => {
		const receipt = { messageId: ID, text: "Accepted by parent (idle)." };

		assert.deepEqual(questionLog({ path: "live", receipt: { ...receipt, verdict: "accepted" } }), {
			verdict: "accepted",
			id: ID,
		});
		// No receipt within the wait: the letter waits in the parent's inbox.
		assert.deepEqual(questionLog({ path: "live", receipt: { ...receipt, verdict: "queued" } }), {
			verdict: "queued",
			id: ID,
		});
	});

	void it("is declined when the parent's receiver declined the letter", () => {
		assert.deepEqual(
			questionLog({ path: "ask-and-end", letter: true, messageId: ID, reason: "your parent waits for your result" }),
			{ verdict: "declined", id: ID },
		);
	});

	void it("is declined with no id and the detail when no letter was written because the parent process is gone", () => {
		assert.deepEqual(
			questionLog({
				path: "ask-and-end",
				letter: false,
				messageId: ID,
				reason: "your parent has no running process",
			}),
			{ verdict: "declined", id: undefined, detail: "no running parent process" },
		);
	});

	void it("is dropped when the parent's intake dropped the letter", () => {
		assert.deepEqual(questionLog({ path: "refused", verdict: "dropped", id: ID, text: "Dropped by parent: x." }), {
			verdict: "dropped",
			id: ID,
		});
	});

	void it("is refused when the call was stopped and the letter taken back, and declined when declined after a stop", () => {
		assert.deepEqual(questionLog({ path: "refused", verdict: "refused", id: undefined, text: "Not sent: x." }), {
			verdict: "refused",
			id: undefined,
		});
		assert.deepEqual(questionLog({ path: "refused", verdict: "declined", id: ID, text: "Not sent: x." }), {
			verdict: "declined",
			id: ID,
		});
	});

	void it("is queued when the letter is out but its receipt could not be read", () => {
		assert.deepEqual(questionLog({ path: "unresolved", messageId: ID, error: new Error("unreadable") }), {
			verdict: "queued",
			id: ID,
		});
	});
});
