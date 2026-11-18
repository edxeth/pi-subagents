import { existsSync } from "node:fs";
import { join } from "node:path";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { sendLetter } from "../../src/runtime/message-sender.ts";
import { duplicateRefusal } from "../../src/runtime/duplicate-letters.ts";
import { startObservationTask } from "../../src/runtime/observation-ledger.ts";
import { forgetOpenQuestion, openQuestion, recordOpenQuestion } from "../../src/runtime/open-question.ts";
import { noteChildQuestionShown } from "../../src/runtime/unanswered-child-questions.ts";
import { inboxPathForSession } from "../../src/session/inbox.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest, waitForSubagentForTest } from "../support/project.ts";
import { PARENT_INBOX, receiverHarness, textOf, waitFor } from "../support/message-receiver-harness.ts";

const QUESTION_ID = "m-0a0b0c0d";

const SENDER = { inbox: PARENT_INBOX, name: "root", agent: "", cwd: "/repo" };

const WAIT_ERROR_SCHEMA = Type.Object({ error: Type.Optional(Type.String()) });

function errorOf(result: AgentToolResult<unknown>) {
	if (!Value.Check(WAIT_ERROR_SCHEMA, result.details)) throw new Error("The wait result has malformed details.");

	return result.details.error;
}

function runningChild(sessionFile: string) {
	const result: SubagentResult = {
		name: "asker",
		task: "Import",
		summary: "done",
		sessionFile,
		exitCode: 0,
		elapsed: 1,
	};

	const runningSubagent: RunningSubagent = {
		id: `asker-${Math.random()}`,
		name: "asker",
		task: "Import",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile,
		completionPromise: Promise.resolve(result),
	};

	return runningSubagent;
}

const DUPLICATE_DROP =
	"the duplicate check dropped it: the same text and kind with the same reply_to from this sender within 10 s";

const SHORT_RECEIPT_WAIT = { timeoutMs: 30, pollMs: 5 };

function busyChildWithQuestion(t: { after(fn: () => void): void }) {
	startObservationTask(undefined);
	const h = receiverHarness();
	t.after(() => h.stop());

	h.setIdle(false);
	h.start();
	recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: Date.now() });
	const running = runningChild(h.sessionFile);
	setRunningSubagentForTest(running);
	noteChildQuestionShown(
		{ id: QUESTION_ID, kind: "question", from: { inbox: inboxPathForSession(h.sessionFile) } },
		"child",
	);

	return { h, running };
}

async function queuedReply(h: ReturnType<typeof receiverHarness>) {
	const sent = await sendLetter(
		{ label: "asker", inbox: h.inbox },
		SENDER,
		{ kind: "note", body: "Use v2.", replyTo: QUESTION_ID },
		SHORT_RECEIPT_WAIT,
	);

	assert.equal(sent.verdict, "queued");

	return sent.messageId;
}

async function lateReceiptWritten(h: ReturnType<typeof receiverHarness>, id: string) {
	h.setIdle(true);
	await waitFor(() => existsSync(join(h.inbox, "receipts", `${id}.json`)), "the late receipt");
}

function reloadedOldEntry(inbox: string) {
	globalThis.piSubagentsUnansweredChildQuestionsV1 = new Map([
		[inbox, { questionId: QUESTION_ID, shownAt: Date.now() }],
	]);
}

void describe("a wait for a child's result after a queued reply to its question", () => {
	afterEach(() => {
		resetSubagentStateForTest();
		globalThis.piSubagentsUnansweredChildQuestionsV1 = undefined;
		forgetOpenQuestion();
		startObservationTask(undefined);
	});

	void it("refuses the wait while the reply has no receipt, and grants it once the receiver accepted the reply", async (t) => {
		const { h, running } = busyChildWithQuestion(t);
		const replyId = await queuedReply(h);

		const early = await waitForSubagentForTest({ id: running.id });

		assert.equal(errorOf(early), "question_open");
		assert.match(textOf(early.content), new RegExp(`reply ${replyId} has no receipt yet`));
		assert.equal(running.resultOwner, undefined);

		await lateReceiptWritten(h, replyId);
		const waited = await waitForSubagentForTest({ id: running.id });

		assert.equal(errorOf(waited), undefined);
		assert.equal(openQuestion(), undefined, "the child's receiver took the reply as the answer");
	});

	void it("refuses the wait for an entry the runtime before a reload wrote, without queued replies", async (t) => {
		const { h, running } = busyChildWithQuestion(t);

		reloadedOldEntry(h.inbox);

		assert.equal(errorOf(await waitForSubagentForTest({ id: running.id })), "question_open");
	});

	void it("keeps a queued reply to such an entry unresolved until the receiver accepts it", async (t) => {
		const { h, running } = busyChildWithQuestion(t);

		reloadedOldEntry(h.inbox);

		const replyId = await queuedReply(h);
		const queued = await waitForSubagentForTest({ id: running.id });

		assert.equal(errorOf(queued), "question_open");
		assert.match(textOf(queued.content), new RegExp(`reply ${replyId} has no receipt yet`));

		await lateReceiptWritten(h, replyId);

		assert.equal(errorOf(await waitForSubagentForTest({ id: running.id })), undefined);
	});

	void it("keeps refusing the wait when the receiver dropped the reply late, with the receiver's reason", async (t) => {
		const { h, running } = busyChildWithQuestion(t);

		const receiverSlot = globalThis.piSubagentsMessageReceiverV1;
		assert.ok(receiverSlot);
		duplicateRefusal(receiverSlot, {
			id: "m-00000001",
			kind: "note",
			body: "Use v2.",
			replyTo: QUESTION_ID,
			sentAt: Date.now(),
			from: SENDER,
		});

		const replyId = await queuedReply(h);

		await lateReceiptWritten(h, replyId);
		const waited = await waitForSubagentForTest({ id: running.id });

		assert.equal(errorOf(waited), "question_open");
		assert.ok(
			textOf(waited.content).includes(`reply ${replyId} was dropped: ${DUPLICATE_DROP}`),
			textOf(waited.content),
		);
		assert.equal(running.resultOwner, undefined, "no wait owns the child");
		assert.equal(openQuestion()?.id, QUESTION_ID, "the child still waits for an answer");

		const again = await waitForSubagentForTest({ id: running.id });

		assert.equal(errorOf(again), "question_open", "the dropped reply stays unanswered on the next call");
	});
});
