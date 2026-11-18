import { spawn } from "node:child_process";
import { once } from "node:events";
import type { TestContext } from "node:test";
import { publishLetter } from "../../src/runtime/message-sender.ts";
import { awaitedQuestionId, noteShownLetter, openQuestion } from "../../src/runtime/open-question.ts";
import { readAnswerWaitSidecar } from "../../src/session/answer-wait-sidecar.ts";
import { createLetterId, inboxPathForSession, takeReceipt } from "../../src/session/inbox.ts";
import {
	answerLetters,
	type Child,
	type ChildEnv,
	loadChild,
	mockExit,
	QUESTION,
	sidecar,
	type ToolResult,
	textOf,
} from "../support/child-question.ts";
import { assert, describe, it, sleep } from "../support/index.ts";
import { toolContext } from "../support/extension-context.ts";
import { beforeSettleEvent } from "./extension-events.ts";

/**
 * `subagent_wait_answer` through the real child extension, in this process
 * (ADR 0006, "Questions"; ticket 14; `src/tools/answer-wait-tool.ts`): a
 * letter that is not a note ends the wait and the question stays open, a note
 * waits, the answer wins over a wake shown in the same drain, a wake the
 * session does not hold yet returns a new wait at once, a wait after the
 * closing cutoff reads the inbox again (also when the reply is already there),
 * and a parent whose process exits during the wait ends the run as "needs
 * input". A child with an idle budget declares each wait to its parent's
 * idle clock (`src/tools/answer-wait-declaration.ts`) and withdraws it
 * whatever ends the wait. The parent is a faithful fake: it claims the question and writes its receipt, then writes
 * letters into the child's inbox, which the child's real receiver reads.
 */

/** The poll interval of `src/runtime/parent-presence-watch.ts`. */
const PRESENCE_POLL_MS = 2000;

const PARENT = { inbox: "", name: "root", agent: "", cwd: "/repo" };

/** Real time the child's receiver gets to claim and show a letter. */
const SHOW_MS = 3000;

/** Real time a note gets to (wrongly) end the wait before the test moves on. */
const NOTE_SETTLE_MS = 300;

/** A child with an idle budget, which declares its wait in `<session file>.wait` while the wait runs. */
function idleBudget(): ChildEnv {
	return { PI_SUBAGENT_IDLE_TIMEOUT: "180", PI_SUBAGENT_TIMEOUT_STARTED_AT: String(Date.now()) };
}

interface WaitingChild {
	child: Child;
	/** The question's id. */
	id: string;
	inbox: string;
	/** Start one `subagent_wait_answer` call. */
	wait(): Promise<ToolResult>;
	/** How many times a wait asked Pi to shut the session down. */
	shutdowns(): number;
	/** Write a letter from the parent into the child's inbox; returns its id. */
	send(kind: "note" | "request", body: string, replyTo?: string): string;
}

async function waitFor(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + SHOW_MS;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(5);
	}
}

/** Whether `pending` has settled, checked after the other microtasks of this tick ran (also under mocked timers). */
async function settled(pending: Promise<unknown>): Promise<boolean> {
	let done = false;
	void pending.then(
		() => (done = true),
		() => (done = true),
	);
	await new Promise((resolve) => setImmediate(resolve));

	return done;
}

/** Load the child as a run that asked a live question, with its receiver reading its inbox. */
async function askingChild(t: TestContext, env: ChildEnv = {}): Promise<WaitingChild> {
	const child = loadChild(t, { env });
	child.start();
	child.recorder.emit({ type: "agent_start" }, child.ctx);
	const ids: string[] = [];
	const parent = setInterval(() => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")), 5);

	try {
		await child.ask({});
	} finally {
		clearInterval(parent);
	}

	const inbox = inboxPathForSession(child.sessionFile);
	const tool = child.recorder.tools.get("subagent_wait_answer");
	assert.ok(tool, "the child has subagent_wait_answer");
	let shutdowns = 0;

	return {
		child,
		id: ids[0],
		inbox,
		wait: async () => {
			const result: ToolResult = await tool.execute(
				"wait",
				{},
				undefined,
				undefined,
				toolContext({ cwd: "/repo", shutdown: () => (shutdowns += 1) }),
			);

			return result;
		},
		shutdowns: () => shutdowns,
		send(kind, body, replyTo) {
			const letterId = createLetterId();
			publishLetter(
				{ label: "scout", inbox },
				{ ...PARENT, inbox: child.parentInbox },
				{ kind, body, replyTo },
				letterId,
			);

			return letterId;
		},
	};
}

/** Whether the child's receiver showed letter `id` to its model. */
function wasShown(child: Child, id: string): boolean {
	return child.recorder.sentMessages.some(({ message }) => JSON.stringify(message.details).includes(id));
}

void describe("subagent_wait_answer and letters that are not the answer (ticket 14)", () => {
	void it("a request from the parent ends the wait, the question stays open, and the receipt names the wait", async (t) => {
		const asking = await askingChild(t, idleBudget());
		const pending = asking.wait();
		assert.equal(readAnswerWaitSidecar(asking.child.sessionFile)?.questionId, asking.id, "the wait is declared");

		const request = asking.send("request", "Stop waiting for a moment: check the build, then wait again.");
		const result = await pending;

		assert.match(textOf(result), /^A request from your parent arrived while you waited: it follows as a message\./);
		assert.match(textOf(result), new RegExp(`Your question ${asking.id} stays open with its reply deadline`));
		assert.equal(result.terminate, undefined);
		assert.deepEqual(result.details, { questionId: asking.id, end: "woken" });
		assert.equal(openQuestion()?.id, asking.id, "the question stays open");
		assert.equal(
			readAnswerWaitSidecar(asking.child.sessionFile),
			undefined,
			"the wake withdrew the declaration: the model works again",
		);
		assert.equal(asking.child.recorder.sentMessages.length, 1, "one letter was shown before the wait returned");
		assert.ok(wasShown(asking.child, request), "the request was shown before the wait returned");
		assert.equal(
			takeReceipt(asking.inbox, request)?.detail,
			`waiting for your answer to ${asking.id}; this request ends its wait`,
		);
	});

	void it("a note waits, and its receipt tells the parent how to end the wait; the answer then ends it", async (t) => {
		const asking = await askingChild(t);
		const pending = asking.wait();

		const note = asking.send("note", "FYI: the build is green.");
		await waitFor(() => wasShown(asking.child, note), "the note to be shown");
		await sleep(NOTE_SETTLE_MS);
		assert.equal(await settled(pending), false, "a note does not end the wait");
		assert.equal(
			takeReceipt(asking.inbox, note)?.detail,
			`waiting for your answer to ${asking.id}; it reads this note when the wait ends: reply with reply_to ${asking.id}, or send a request`,
		);

		const answer = asking.send("note", "Use schema v2.", asking.id);
		const result = await pending;
		assert.match(textOf(result), new RegExp(`^The answer to your question ${asking.id} arrived`));
		assert.equal(openQuestion(), undefined, "the question is answered");
		assert.equal(
			takeReceipt(asking.inbox, answer)?.detail,
			`waiting for your answer to ${asking.id}; this reply ends its wait`,
		);
	});

	void it("a request and the answer shown in one drain: the wait returns once, with the answer", async (t) => {
		const asking = await askingChild(t);
		const pending = asking.wait();
		const from = { name: "root", agent: "" };

		// The receiver shows both letters of one drain before the wait's promise can run.
		noteShownLetter({ id: createLetterId(), kind: "request", replyTo: undefined, from }, "parent");
		noteShownLetter({ id: createLetterId(), kind: "note", replyTo: asking.id, from }, "parent");
		const result = await pending;

		assert.match(textOf(result), new RegExp(`^The answer to your question ${asking.id} arrived`));
		assert.deepEqual(result.details, { questionId: asking.id, end: "answered" });
	});

	void it("a request shown before the wait and not yet in the session returns the wait at once; once the session holds it, the wait waits", async (t) => {
		const asking = await askingChild(t, idleBudget());
		const request = asking.send("request", "Check the build first.");
		await waitFor(() => wasShown(asking.child, request), "the request to be shown");

		const first = await asking.wait();
		assert.match(textOf(first), /^A request from your parent is still queued for you: it follows as a message\./);
		assert.match(textOf(first), new RegExp(`Your question ${asking.id} stays open`));
		assert.deepEqual(first.details, { questionId: asking.id, end: "woken" });
		assert.equal(
			readAnswerWaitSidecar(asking.child.sessionFile),
			undefined,
			"a wait that returned at once declares nothing",
		);

		// Pi records the steer when it delivers it to the model's next request.
		const sent = asking.child.recorder.sentMessages.at(-1)?.message;
		assert.ok(sent);
		asking.child.sessionManager.appendCustomMessageEntry(sent.customType, sent.content, sent.display, sent.details);
		const pending = asking.wait();
		await sleep(NOTE_SETTLE_MS);
		assert.equal(await settled(pending), false, "a wake the session holds was read: the wait waits");

		asking.send("note", "Use schema v2.", asking.id);
		assert.match(textOf(await pending), new RegExp(`^The answer to your question ${asking.id} arrived`));
	});

	void it("after the closing cutoff, a wait reads the inbox again: a reply already pending answers it at once", async (t) => {
		const asking = await askingChild(t, idleBudget());
		// The run reaches its closing cutoff: the receiver stops reading the inbox (print mode, no child left).
		await asking.child.recorder.emitAndCollect(beforeSettleEvent(), asking.child.ctx);
		const answer = asking.send("note", "Use schema v2.", asking.id);
		await sleep(NOTE_SETTLE_MS);
		assert.ok(!wasShown(asking.child, answer), "nothing reads the inbox after the cutoff");

		const pending = asking.wait();
		await waitFor(() => wasShown(asking.child, answer), "the reopened receiver to show the reply");
		assert.equal(
			await settled(pending),
			true,
			"the wait returned at once: the reply settled the question as it reopened",
		);
		const result = await pending;
		assert.match(textOf(result), new RegExp(`^The answer to your question ${asking.id} arrived`));
		assert.deepEqual(result.details, { questionId: asking.id, end: "answered" });
		assert.equal(openQuestion(), undefined);
		assert.equal(
			readAnswerWaitSidecar(asking.child.sessionFile),
			undefined,
			"a wait the reopen answered declares nothing",
		);
	});

	void it("a refused declaration fails the call before the wait: nothing waits, and the question stays open", async (t) => {
		// An idle budget without the run's start instant: the parent could not match the record to this run.
		const asking = await askingChild(t, { PI_SUBAGENT_IDLE_TIMEOUT: "180" });

		await assert.rejects(asking.wait(), /PI_SUBAGENT_TIMEOUT_STARTED_AT/);
		assert.equal(awaitedQuestionId(), undefined, "no wait is left marked as running");
		assert.equal(readAnswerWaitSidecar(asking.child.sessionFile), undefined);
		assert.equal(openQuestion()?.id, asking.id, "the question stays open");
	});

	void it("the parent's process exits during the wait: the run ends as needs input with the question", async (t) => {
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));
		const asking = await askingChild(t, { ...idleBudget(), PI_SUBAGENT_PARENT_PID: String(parentProcess.pid) });
		// The presence poll and the forced exit run on mocked timers from here; the receiver's watcher is real.
		const exit = mockExit(t, ["setTimeout", "setInterval"]);
		const pending = asking.wait();
		assert.equal(readAnswerWaitSidecar(asking.child.sessionFile)?.questionId, asking.id, "the wait is declared");

		t.mock.timers.tick(PRESENCE_POLL_MS);
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");
		t.mock.timers.tick(PRESENCE_POLL_MS);
		assert.equal(await settled(pending), false, "one reading without the parent is not enough");
		t.mock.timers.tick(PRESENCE_POLL_MS);
		const result = await pending;

		assert.match(
			textOf(result),
			/^Your parent has no running process, so no answer can come\. Your question is recorded as the outcome of this run, "needs input": whoever resumes this session reads it and can answer in the task\. This session is closing now; make no more tool calls\.$/,
		);
		assert.equal(result.terminate, true);
		assert.deepEqual(result.details, { questionId: asking.id, end: "parent-gone" });
		assert.equal(
			readAnswerWaitSidecar(asking.child.sessionFile),
			undefined,
			"the parent-gone end withdrew the declaration",
		);
		assert.deepEqual(sidecar(asking.child.sessionFile), {
			type: "ping",
			name: "scout",
			message: QUESTION,
			outputTokens: 0,
		});
		assert.equal(openQuestion(), undefined, "the question ended with the run");
		// The shutdown request fires on the next tick; the forced exit 750 ms after the outcome.
		t.mock.timers.tick(1);
		assert.equal(asking.shutdowns(), 1);
		t.mock.timers.tick(750);
		assert.equal(exit.mock.callCount(), 1, "the forced exit backs the shutdown up");
	});
});
