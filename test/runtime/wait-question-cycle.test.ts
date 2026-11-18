import { join } from "node:path";
import { sendLetter } from "../../src/runtime/message-sender.ts";
import { noteChildQuestionShown, unansweredChildQuestion } from "../../src/runtime/unanswered-child-questions.ts";
import {
	claimLetter,
	ensureInbox,
	inboxPathForSession,
	listPendingLetters,
	writeReceipt,
} from "../../src/session/inbox.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { detailsOf, textOf } from "./report-details.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest, waitForSubagentForTest } from "../support/project.ts";

/**
 * No wait cycle (ADR 0006, "Questions"; ticket 14): a parent's wait for a
 * child's result (a sync launch or resume, or a mixed batch) refuses a
 * running child whose question this session was shown and has not answered,
 * because the child may be waiting for that answer. A reply the
 * child's receiver accepted answers it (a queued one: `wait-queued-reply.test.ts`); a question from an earlier run of
 * the child (before a resume) refuses nothing.
 */

const QUESTION_ID = "m-0a0b0c0d";

const SENDER = { inbox: "/s/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

/** A reason the child's receiver can drop the parent's reply for: its own message-from rule. */
const RULE_DROP = "its message-from rule (children) does not allow its parent";

function runningChild(startTime: number): RunningSubagent {
	const sessionFile = join(createTestDir(), "asker.jsonl");

	const result: SubagentResult = {
		name: "asker",
		task: "Import",
		summary: "done",
		sessionFile,
		exitCode: 0,
		elapsed: 1,
	};

	return {
		id: `asker-${Math.random()}`,
		name: "asker",
		task: "Import",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime,
		sessionFile,
		completionPromise: Promise.resolve(result),
	};
}

/** The parent's receiver showed the child's question. */
function showQuestion(running: RunningSubagent) {
	noteChildQuestionShown(
		{ id: QUESTION_ID, kind: "question", from: { inbox: inboxPathForSession(running.sessionFile) } },
		"child",
	);
}

/** The child's receiver, faked: claim every pending letter and answer it with `verdict`. */
function answerLetters(inbox: string, verdict: "accepted" | "dropped", detail: string): void {
	for (const name of listPendingLetters(inbox)) {
		const claimed = claimLetter(inbox, name);

		if (claimed) writeReceipt(inbox, { id: claimed.id, verdict, detail });
	}
}

/** Reply to the question while a fake child receiver answers receipts with `verdict`. */
async function reply(running: RunningSubagent, verdict: "accepted" | "dropped") {
	const inbox = inboxPathForSession(running.sessionFile);
	ensureInbox(inbox);
	const child = setInterval(() => answerLetters(inbox, verdict, verdict === "dropped" ? RULE_DROP : "idle"), 5);

	try {
		return await sendLetter({ label: "asker", inbox }, SENDER, { kind: "note", body: "Use v2.", replyTo: QUESTION_ID });
	} finally {
		clearInterval(child);
	}
}

void describe("a wait for a child's result and its open question (ticket 14)", () => {
	afterEach(() => {
		resetSubagentStateForTest();
		globalThis.piSubagentsUnansweredChildQuestionsV1 = undefined;
	});

	void it("refuses to wait for a child whose question it has not answered, and takes no ownership", async () => {
		const running = runningChild(Date.now());
		setRunningSubagentForTest(running);
		showQuestion(running);

		const waited = await waitForSubagentForTest({ id: running.id });

		assert.equal(detailsOf(waited).error, "question_open");
		assert.match(textOf(waited), new RegExp(`asked you question ${QUESTION_ID}`));
		assert.match(textOf(waited), new RegExp(`subagent_message \\(to "${running.id}", reply_to "${QUESTION_ID}"\\)`));
		assert.match(textOf(waited), /This call does not wait for its result\.$/);
		assert.equal(running.resultOwner, undefined);
	});

	void it("waits once the reply is out, and refuses again while the reply was dropped", async () => {
		const running = runningChild(Date.now());
		setRunningSubagentForTest(running);
		showQuestion(running);

		assert.equal((await reply(running, "dropped")).verdict, "dropped");
		assert.equal(
			unansweredChildQuestion(inboxPathForSession(running.sessionFile), running.startTime)?.questionId,
			QUESTION_ID,
		);

		assert.equal((await reply(running, "accepted")).verdict, "accepted");
		const waited = await waitForSubagentForTest({ id: running.id });
		assert.equal(detailsOf(waited).error, undefined);
	});

	void it("a question from an earlier run of the child refuses no wait on its resumed run", async () => {
		const running = runningChild(Date.now() + 60_000);
		showQuestion(running);
		setRunningSubagentForTest(running);

		const waited = await waitForSubagentForTest({ id: running.id });
		assert.equal(detailsOf(waited).error, undefined);
	});

	void it("notes only a child's question", () => {
		const inbox = "/s/child.jsonl.inbox";
		noteChildQuestionShown({ id: QUESTION_ID, kind: "request", from: { inbox } }, "child");
		noteChildQuestionShown({ id: QUESTION_ID, kind: "question", from: { inbox } }, "parent");
		assert.equal(unansweredChildQuestion(inbox, 0), undefined);
	});
});
