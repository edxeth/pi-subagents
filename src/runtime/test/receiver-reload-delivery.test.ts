import type { TestContext } from "node:test";
import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { forgetOpenQuestion, openQuestion, recordOpenQuestion } from "../open-question.ts";
import { type Letter, takeReceipt, writeLetter } from "../../session/inbox.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { letter, waitFor } from "../../../test/support/message-receiver-harness.ts";
import { receiverSdkSession } from "../../../test/support/receiver-sdk-session.ts";

const QUESTION_ID = "m-0a0b0c0d";

async function reloadWith(t: TestContext, letters: Letter[], withOpenQuestion: boolean) {
	let inbox = "";

	const inject: ExtensionFactory = (pi) => {
		pi.on("session_shutdown", (event) => {
			if (event.reason === "reload") for (const each of letters) writeLetter(inbox, each);
		});
	};

	const h = await receiverSdkSession(t, { persisted: true, before: [inject] });
	inbox = h.inbox;
	t.after(() => forgetOpenQuestion());
	await h.session.prompt("First step.");
	const baseline = h.runs;

	if (withOpenQuestion) recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: Date.now() });
	await h.session.reload();
	const receipts: Array<string | undefined> = [];

	for (const each of letters) {
		let receipt: string | undefined;
		// oxlint-disable-next-line no-await-in-loop -- one receipt after the other, in inbox order
		await waitFor(() => (receipt = takeReceipt(h.inbox, each.id)?.detail) !== undefined, `the receipt of ${each.id}`);
		receipts.push(receipt);
	}

	const pass = h.passes;
	await waitFor(() => h.passes >= pass + 2, "receiver passes after the receipts");
	await h.session.waitForIdle();

	return { newRuns: h.runs - baseline, receipts };
}

void describe("letters that arrive during /reload follow the live rules (review F10)", () => {
	void it("a request with no open question starts one turn, as it does a second later", async (t) => {
		const run = await reloadWith(t, [letter({ kind: "request", body: "Run the checks." })], false);

		assert.equal(run.newRuns, 1);
		assert.deepEqual(run.receipts, ["idle; this request starts a turn"]);
	});

	void it("a note answer to the open question starts one turn without an answer wait", async (t) => {
		const run = await reloadWith(t, [letter({ replyTo: QUESTION_ID })], true);

		assert.equal(run.newRuns, 1);
		assert.deepEqual(run.receipts, ["idle; this note starts a turn"]);
		assert.equal(openQuestion(), undefined, "the answer closed the question");
	});

	void it("a request's delivery does not depend on its place next to an answer in the inbox", async (t) => {
		const now = Date.now();

		const requestFirst = await reloadWith(
			t,
			[
				letter({ kind: "request", body: "Run the checks.", sentAt: now }),
				letter({ replyTo: QUESTION_ID, sentAt: now + 1 }),
			],
			true,
		);

		forgetOpenQuestion();

		const answerFirst = await reloadWith(
			t,
			[
				letter({ replyTo: QUESTION_ID, sentAt: now }),
				letter({ kind: "request", body: "Run the checks.", sentAt: now + 1 }),
			],
			true,
		);

		assert.equal(requestFirst.receipts[0], answerFirst.receipts[1]);
		assert.equal(requestFirst.receipts[0], "idle; this request starts a turn");
	});
});
