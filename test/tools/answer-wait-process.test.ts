import { describe, it, type TestContext } from "node:test";
import { createLetterId, inboxPathForSession } from "../../src/session/inbox.ts";
import { publishLetter } from "../../src/runtime/message-sender.ts";
import { FINAL_REPORT, startWaitChild, WAIT_QUESTION, type WaitChild } from "../support/answer-wait-child.ts";
import { answerLetters } from "../support/child-question.ts";
import { assert } from "../support/index.ts";

/**
 * `subagent_wait_answer` in a real `pi -p` child process (ADR 0006,
 * "Questions" and "Terminal outcome precedence"; ticket 14). The test is the
 * parent: its receiver accepts the question, and it writes the reply letter
 * into the child's inbox. The child process must stay alive while it waits
 * (Pi's print mode exits once nothing referenced is left), end at its reply
 * deadline as "needs input" (exit 0, never a timeout), and exit at once on
 * SIGTERM during the wait (Pi's print-mode signal handler disposes the
 * session; the wait ends at `session_shutdown`).
 */

const ANSWER = "Use schema v2.";

/** Pi's print mode exits with 128 + 15 after SIGTERM. */
const SIGTERM_EXIT_CODE = 143;

/** Startup of a Pi CLI process, generous for a loaded machine. */
const START_MS = 30_000;

/** How soon the child must exit after SIGTERM, or after its deadline (forced exit 750 ms, plus slack). */
const PROMPT_EXIT_MS = 3_000;

/** How long a started child may take to end its run after the answer or its short reply deadline, generous for a loaded machine. */
const RUN_END_MS = 30_000;

async function waitUntil(done: () => boolean, ms: number, what: string): Promise<void> {
	const deadline = Date.now() + ms;

	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/**
 * The child's exit, or a failure naming the hung child within `ms`: a child
 * that never exits must fail the test, so its cleanup (`t.after`) kills it,
 * rather than hang the suite.
 */
async function exitWithin(
	child: WaitChild,
	ms: number,
	what: string,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; at: number }> {
	let timer: NodeJS.Timeout | undefined;

	const hung = new Promise<never>((_resolve, reject) => {
		timer = setTimeout(
			() => reject(new Error(`the pi -p child did not exit within ${ms} ms ${what}; stderr: ${child.stderr()}`)),
			ms,
		);
	});

	try {
		return await Promise.race([child.exited, hung]);
	} finally {
		clearTimeout(timer);
	}
}

/** Start the child and act as its parent's receiver, which accepts the question; returns the question's id. */
async function askingChild(t: TestContext, replyDeadlineSeconds: number): Promise<{ child: WaitChild; id: string }> {
	const child = startWaitChild(replyDeadlineSeconds);
	const sent: string[] = [];
	const parent = setInterval(() => sent.push(...answerLetters(child.parentInbox, "accepted", "idle")), 20);
	t.after(() => {
		clearInterval(parent);
		child.process.kill("SIGKILL");
	});
	await waitUntil(() => sent.length > 0, START_MS, "the question letter");

	return { child, id: sent[0] };
}

void describe("subagent_wait_answer in a real pi -p child (ticket 14)", () => {
	void it("the answer ends the wait, and the child goes on and finishes", async (t) => {
		const { child, id } = await askingChild(t, 60);
		// The wait is the second request's tool call; the reply comes while it runs.
		await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
		await new Promise((resolve) => setTimeout(resolve, 300));
		publishLetter(
			{ label: "scout", inbox: inboxPathForSession(child.sessionFile) },
			{ inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() },
			{ kind: "note", body: ANSWER, replyTo: id },
			createLetterId(),
		);

		const exit = await exitWithin(child, RUN_END_MS, "after the answer");
		assert.equal(exit.code, 0, child.stderr());
		const requests = child.requests();
		assert.equal(requests.length, 3, "the model was asked again after the wait");
		assert.match(requests[2], new RegExp(`The answer to your question ${id} arrived`));
		assert.ok(requests[2].includes(ANSWER), "the answer is in the next request");
		assert.equal(child.sidecar()?.type, "done");
		assert.equal(child.stdout().trim(), FINAL_REPORT, "print mode printed the final report");
	});

	void it("the reply deadline ends the run as needs input with the question, never as a timeout", async (t) => {
		const { child } = await askingChild(t, 2);
		const exit = await exitWithin(child, RUN_END_MS, "after its reply deadline");

		assert.equal(exit.code, 0, child.stderr());
		assert.equal(exit.signal, null);
		const outcome = child.sidecar();
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, WAIT_QUESTION);
		assert.equal(child.requests().length, 2, "the model was not asked again after the deadline");
	});

	void it("SIGTERM during the wait exits promptly", async (t) => {
		const { child } = await askingChild(t, 600);
		await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
		// The tool call starts after the response that asks for it.
		await new Promise((resolve) => setTimeout(resolve, 500));
		const signalledAt = Date.now();
		child.process.kill("SIGTERM");
		const exit = await exitWithin(child, PROMPT_EXIT_MS, "after SIGTERM");

		assert.ok(exit.at - signalledAt < PROMPT_EXIT_MS, `exited ${exit.at - signalledAt} ms after SIGTERM`);
		assert.equal(exit.code, SIGTERM_EXIT_CODE, child.stderr());
		// A stop is no normal end: no "needs input", only the shutdown's done, which the parent's facts outrank.
		assert.equal(child.sidecar()?.type, "done");
	});
});
