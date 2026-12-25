import { waitForSubagent } from "../../child-run/wait-result.ts";
import { join } from "node:path";
import { sendLetter } from "../message-sender.ts";
import { noteChildQuestionShown, unansweredChildQuestion } from "../questions/unanswered-child-questions.ts";
import { claimLetter, inboxPathForSession, listPendingLetters, writeReceipt } from "../inbox.ts";
import { ensurePrivateFolder } from "../private-files.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { detailsOf, textOf } from "../../../test/support/report-details.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { resetSubagentState, setRunningSubagent } from "../../../test/support/running-subagents.ts";

const QUESTION_ID = "m-0a0b0c0d";

const SENDER = { inbox: "/s/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

const RULE_DROP = "its message-from rule (children) does not allow its parent";

function runningChild(startTime: number) {
	const sessionFile = join(createTestDir(), "asker.jsonl");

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
		startTime,
		sessionFile,
		completionPromise: Promise.resolve(result),
	};

	return runningSubagent;
}

function showQuestion(running: RunningSubagent) {
	noteChildQuestionShown(
		{ id: QUESTION_ID, kind: "question", from: { inbox: inboxPathForSession(running.sessionFile) } },
		"child",
	);
}

function answerLetters(inbox: string, verdict: "accepted" | "dropped", detail: string) {
	for (const name of listPendingLetters(inbox)) {
		const claimed = claimLetter(inbox, name);

		if (claimed) writeReceipt(inbox, { id: claimed.id, verdict, detail });
	}
}

async function reply(running: RunningSubagent, verdict: "accepted" | "dropped") {
	const inbox = inboxPathForSession(running.sessionFile);
	ensurePrivateFolder(inbox);
	const child = setInterval(() => answerLetters(inbox, verdict, verdict === "dropped" ? RULE_DROP : "idle"), 5);

	try {
		return await sendLetter({ label: "asker", inbox }, SENDER, { kind: "note", body: "Use v2.", replyTo: QUESTION_ID });
	} finally {
		clearInterval(child);
	}
}

void describe("a wait for a child's result and its open question (ticket 14)", () => {
	afterEach(() => {
		resetSubagentState();
	});

	void it("refuses to wait for a child whose question it has not answered, and takes no ownership", async () => {
		const running = runningChild(Date.now());
		setRunningSubagent(running);
		showQuestion(running);

		const waited = await waitForSubagent({ id: running.id });

		assert.equal(detailsOf(waited).error, "question_open");
		assert.match(textOf(waited), new RegExp(`asked you question ${QUESTION_ID}`));
		assert.match(textOf(waited), new RegExp(`subagent_message \\(to "${running.id}", reply_to "${QUESTION_ID}"\\)`));
		assert.match(textOf(waited), /This call does not wait for its result\.$/);
		assert.equal(running.resultOwner, undefined);
	});

	void it("waits once the reply is out, and refuses again while the reply was dropped", async (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
		const running = runningChild(Date.now());
		setRunningSubagent(running);
		showQuestion(running);

		assert.equal((await reply(running, "dropped")).verdict, "dropped");
		assert.equal(
			unansweredChildQuestion(inboxPathForSession(running.sessionFile), running.startTime)?.questionId,
			QUESTION_ID,
		);

		assert.equal((await reply(running, "accepted")).verdict, "accepted");
		const waited = await waitForSubagent({ id: running.id });
		assert.equal(detailsOf(waited).error, undefined);
	});

	void it("a question from an earlier run of the child refuses no wait on its resumed run", async () => {
		const running = runningChild(Date.now() + 60_000);
		showQuestion(running);
		setRunningSubagent(running);

		const waited = await waitForSubagent({ id: running.id });
		assert.equal(detailsOf(waited).error, undefined);
	});

	void it("notes only a child's question", () => {
		const inbox = "/s/child.jsonl.inbox";
		noteChildQuestionShown({ id: QUESTION_ID, kind: "request", from: { inbox } }, "child");
		noteChildQuestionShown({ id: QUESTION_ID, kind: "question", from: { inbox } }, "parent");
		assert.equal(unansweredChildQuestion(inbox, 0), undefined);
	});
});
