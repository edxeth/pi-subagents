import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, it, type TestContext } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { publishLetter } from "../../src/runtime/message-sender.ts";
import { readAnswerWaitSidecar } from "../../src/session/answer-wait-sidecar.ts";
import { createLetterId, inboxPathForSession } from "../../src/session/inbox.ts";
import { isJsonObject, parseJson, readJsonString } from "../../src/session/session-json.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	CUTOFF_NOTE,
	FINAL_REPORT,
	INTERIM_REPORT,
	startWaitChild,
	WAIT_QUESTION,
	type WaitChild,
	type WaitChildOptions,
} from "../support/answer-wait-child.ts";
import { answerLetters } from "../support/child-question.ts";
import { assert, sleep } from "../support/index.ts";

/**
 * `subagent_wait_answer` in a real `pi -p` child process (ADR 0006,
 * "Questions" and "Terminal outcome precedence"; ticket 14). The test is the
 * parent: its receiver accepts the question, and it writes the reply letter
 * into the child's inbox. The child process must stay alive while it waits
 * (Pi's print mode exits once nothing referenced is left), end at its reply
 * deadline as "needs input" (exit 0, never a timeout), and exit at once on
 * SIGTERM during the wait (Pi's print-mode signal handler disposes the
 * session; the wait ends at `session_shutdown`). A request from the parent
 * ends the wait too (the model reads it and waits again); a note waits. With
 * Pi's default `steeringMode` (one queued steer per request) a note queued
 * before the request takes the next request, and the request is still queued:
 * the next wait returns at once so that the tool boundary delivers it. A child
 * with an idle budget declares the wait to its parent's idle clock for as long
 * as it runs (`src/tools/answer-wait-declaration.ts`), so the real parent
 * watcher lets it wait out its reply deadline instead of stopping it as an
 * idle-timeout.
 */

/** An idle budget the wait outlasts; the parent's watcher must not spend it while the child waits. */
const IDLE_TIMEOUT_SECONDS = 2;

const ANSWER = "Use schema v2.";

const NOTE = "FYI: the staging database is back.";

const REQUEST = "Stop waiting for a moment: check the staging database, then wait for my answer again.";

/** Real time a letter gets to end the wait after it is written, generous for a loaded machine. */
const WAKE_MS = 10_000;

/** Real time a note gets to (wrongly) end the wait before the test moves on. */
const NOTE_SETTLE_MS = 2_500;

/** How soon the child must exit after its parent's process is gone: two presence readings 2 s apart, the forced exit, and slack. */
const PARENT_GONE_MS = 12_000;

/** Pi's print mode exits with 128 + 15 after SIGTERM. */
const SIGTERM_EXIT_CODE = 143;

/** Startup of a Pi CLI process, generous for a loaded machine. */
const START_MS = 30_000;

/** How soon the child must exit after SIGTERM, or after its deadline (forced exit 750 ms, plus slack). */
const PROMPT_EXIT_MS = 3_000;

/** How long a started child may take to end its run after the answer or its short reply deadline, generous for a loaded machine. */
const RUN_END_MS = 30_000;

/** The messages of a logged request after the system prompt, each as its role and a short text, for a failure message. */
function outline(request: string): string {
	const messages = parseJson(request);

	if (!Array.isArray(messages)) return request.slice(0, 200);

	return messages
		.slice(1)
		.map((message) => {
			if (!isJsonObject(message)) return "?";
			const { role, content } = message;
			const blocks = Array.isArray(content) ? content : [content];

			const text = blocks
				.map((block) =>
					isJsonObject(block)
						? (readJsonString(block.text) ?? readJsonString(block.name) ?? "")
						: (readJsonString(block) ?? ""),
				)
				.join(" ");

			return `${readJsonString(role) ?? "?"}: ${text.replace(/\s+/g, " ").slice(0, 160)}`;
		})
		.join("\n");
}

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

/**
 * Start the child and act as its parent's receiver, which accepts every question; returns the first question's id and
 * `sent`, the ids of the questions accepted so far, in order.
 */
async function askingChild(
	t: TestContext,
	replyDeadlineSeconds: number,
	options: WaitChildOptions = {},
): Promise<{ child: WaitChild; id: string; sent: string[] }> {
	const child = startWaitChild(replyDeadlineSeconds, options);
	const sent: string[] = [];
	const parent = setInterval(() => sent.push(...answerLetters(child.parentInbox, "accepted", "idle")), 20);
	t.after(() => {
		clearInterval(parent);
		child.process.kill("SIGKILL");

		// A detached child is its own group; the leader's death does not take the group with it.
		if (options.detached && child.process.pid !== undefined) {
			try {
				process.kill(-child.process.pid, "SIGKILL");
			} catch {
				// The group is already gone.
			}
		}
	});
	await waitUntil(() => sent.length > 0, START_MS, "the question letter");

	return { child, id: sent[0], sent };
}

/**
 * A note, then a request, during the first wait; the model waits again until the answer. Returns the requests
 * after the one that held the wake, and the question's id, once the child has finished.
 */
async function requestDuringWait(t: TestContext, options: WaitChildOptions) {
	const { child, id } = await askingChild(t, 60, options);
	await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
	await new Promise((resolve) => setTimeout(resolve, 300));
	const parent = { inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() };
	const to = { label: "scout", inbox: inboxPathForSession(child.sessionFile) };

	publishLetter(to, parent, { kind: "note", body: NOTE, replyTo: undefined }, createLetterId());
	await new Promise((resolve) => setTimeout(resolve, NOTE_SETTLE_MS));
	assert.equal(child.requests().length, 2, "a note does not end the wait");

	publishLetter(to, parent, { kind: "request", body: REQUEST, replyTo: undefined }, createLetterId());
	await waitUntil(() => child.requests().length >= 3, WAKE_MS, "the model request after the request letter");
	const woken = child.requests()[2];
	assert.match(woken, /A request from your parent arrived while you waited/);
	assert.match(woken, new RegExp(`Your question ${id} stays open`));
	assert.ok(woken.includes(NOTE), "the note that waited comes with the wake");

	// The model reads what it got and waits again, until the answer ends the last wait.
	await waitUntil(() => child.requests().length >= (options.waits ?? 1) + 1, WAKE_MS, "the last wait call");
	await new Promise((resolve) => setTimeout(resolve, 300));
	publishLetter(to, parent, { kind: "note", body: ANSWER, replyTo: id }, createLetterId());
	const exit = await exitWithin(child, RUN_END_MS, "after the answer");
	assert.equal(exit.code, 0, child.stderr());
	const requests = child.requests();
	assert.equal(requests.length, (options.waits ?? 1) + 2, "the model was asked once after each wait");
	const last = requests.at(-1) ?? "";
	assert.ok(
		new RegExp(`The answer to your question ${id} arrived`).test(last),
		`the last request holds the answer:\n${outline(last)}`,
	);
	assert.ok(last.includes(ANSWER), "the answer is in the last request");
	assert.equal(child.sidecar()?.type, "done");
	assert.equal(child.stdout().trim(), FINAL_REPORT, "print mode printed the final report");

	return { requests, id };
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

	void it("a request from the parent ends the wait and the child waits again; a note does not (steeringMode all)", async (t) => {
		const { requests } = await requestDuringWait(t, { waits: 2, steeringMode: "all" });

		assert.ok(requests[2].includes(REQUEST), "the request is in the request after the wake, with the note");
	});

	void it("with one steer per request, the queued request returns the next wait at once, and the model reads it next", async (t) => {
		const { requests, id } = await requestDuringWait(t, { waits: 3, steeringMode: "one-at-a-time" });

		assert.ok(!requests[2].includes(REQUEST), "the note took the request after the wake; the request is still queued");
		assert.match(requests[3], /A request from your parent is still queued for you/);
		assert.match(requests[3], new RegExp(`Your question ${id} stays open`));
		assert.ok(requests[3].includes(REQUEST), "the request arrived at the tool boundary of the returned wait");
	});

	void it("the reply deadline ends the run as needs input with the question, never as a timeout", async (t) => {
		const { child } = await askingChild(t, 2, { idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS });
		const exit = await exitWithin(child, RUN_END_MS, "after its reply deadline");

		assert.equal(exit.code, 0, child.stderr());
		assert.equal(exit.signal, null);
		const outcome = child.sidecar();
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, WAIT_QUESTION);
		assert.equal(child.requests().length, 2, "the model was not asked again after the deadline");
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "the deadline withdrew the declared wait");
	});

	void it("the parent's process exits during the wait: the child ends as needs input within seconds, not at its deadline", async (t) => {
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));
		assert.ok(parentProcess.pid);
		const { child } = await askingChild(t, 120, { parentPid: parentProcess.pid });
		await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
		await new Promise((resolve) => setTimeout(resolve, 300));
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");
		const goneAt = Date.now();

		const exit = await exitWithin(child, PARENT_GONE_MS, "after its parent's process exited");
		assert.ok(exit.at - goneAt < PARENT_GONE_MS, `exited ${exit.at - goneAt} ms after the parent was gone`);
		assert.equal(exit.code, 0, child.stderr());
		assert.equal(exit.signal, null);
		const outcome = child.sidecar();
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, WAIT_QUESTION);
		assert.equal(child.requests().length, 2, "the model was not asked again");
	});

	for (const autoExit of [false, true]) {
		void it(`a question after the closing cutoff waits without an early verdict (auto-exit ${autoExit})`, async (t) => {
			const { child, id, sent } = await askingChild(t, 8, { askAgainAfterCutoff: true, autoExit });
			await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
			await new Promise((resolve) => setTimeout(resolve, 300));
			const parent = { inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() };
			const to = { label: "scout", inbox: inboxPathForSession(child.sessionFile) };
			publishLetter(to, parent, { kind: "note", body: ANSWER, replyTo: id }, createLetterId());

			// The model reports and ends its turn; the note the fixture writes at that boundary is what the closing cutoff drains.
			await waitUntil(() => child.requests().length >= 5, WAKE_MS, "the second wait call");
			const asked = child.requests()[3];
			assert.ok(asked.includes(INTERIM_REPORT) && asked.includes(CUTOFF_NOTE), "the cutoff's request holds the note");
			await waitUntil(() => sent.length >= 2, WAKE_MS, "the second question's letter");
			assert.equal(child.sidecar(), undefined, "a continuing run has no terminal verdict");
			const second = sent[1];
			await new Promise((resolve) => setTimeout(resolve, 300));
			publishLetter(to, parent, { kind: "note", body: "Users first.", replyTo: second }, createLetterId());

			const exit = await exitWithin(child, RUN_END_MS, "after the second answer");
			assert.equal(exit.code, 0, child.stderr());
			const requests = child.requests();
			assert.equal(requests.length, 6, "the model was asked again after the second wait: the answer arrived");
			assert.match(requests[5], new RegExp(`The answer to your question ${second} arrived`));
			assert.ok(requests[5].includes("Users first."), "the second answer is in the last request");
			assert.equal(child.sidecar()?.type, "done", "the run ended with a completion, not at the reply deadline");
			assert.equal(child.sidecar()?.outputTokens, 6, "the verdict includes the continuation's usage");
			assert.equal(child.stdout().trim(), FINAL_REPORT);
		});
	}

	void it("SIGTERM during the wait exits promptly", async (t) => {
		const { child } = await askingChild(t, 600, { idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS });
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
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "the stop withdrew the declared wait");
	});

	void it("declares its wait to the parent's idle clock while the wait runs, and withdraws it with the answer", async (t) => {
		const replyDeadlineSeconds = 60;
		const { child, id } = await askingChild(t, replyDeadlineSeconds, { idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS });
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "an open question alone is no wait");

		await waitUntil(() => readAnswerWaitSidecar(child.sessionFile) !== undefined, START_MS, "the declared wait");
		const declared = readAnswerWaitSidecar(child.sessionFile);
		assert.ok(declared);
		assert.equal(declared.questionId, id);
		assert.equal(declared.runStartedAt, child.startedAt, "the record names the run the parent started");
		const remaining = declared.deadlineAt - Date.now();
		assert.ok(
			remaining > 0 && remaining <= replyDeadlineSeconds * 1000,
			`the declared deadline is the reply deadline (${remaining} ms ahead)`,
		);

		publishLetter(
			{ label: "scout", inbox: inboxPathForSession(child.sessionFile) },
			{ inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() },
			{ kind: "note", body: ANSWER, replyTo: id },
			createLetterId(),
		);
		const exit = await exitWithin(child, RUN_END_MS, "after the answer");
		assert.equal(exit.code, 0, child.stderr());
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "the answer withdrew the declared wait");
	});

	void it("outlives its idle budget under the real parent watcher while it waits, and ends as needs input", async (t) => {
		// The issue itself: idle-timeout below the reply deadline must not stop a waiting child.
		const replyDeadlineSeconds = 2 * IDLE_TIMEOUT_SECONDS + 2;

		const { child } = await askingChild(t, replyDeadlineSeconds, {
			idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
			detached: true,
		});

		await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
		// The declaration follows the wait call within milliseconds; the bound keeps a child that never
		// declares (the old behavior) observable under the watcher instead of failing here.
		const declaredBy = Date.now() + PROMPT_EXIT_MS;

		// oxlint-disable-next-line no-await-in-loop -- Polling: the record is re-read after each delay.
		while (readAnswerWaitSidecar(child.sessionFile) === undefined && Date.now() < declaredBy) await sleep(20);

		const running: RunningSubagent = {
			id: "scout",
			name: "scout",
			task: "Import the tables.",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			startTime: child.startedAt,
			sessionFile: child.sessionFile,
			timeoutBudget: { idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS },
			childProcess: child.process,
		};

		const signals: NodeJS.Signals[] = [];

		const result = await watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_running, signal) {
					signals.push(signal);
					child.process.kill(signal);
				},
			},
			new AbortController().signal,
		);

		assert.deepEqual(signals, [], "the watcher never stopped the waiting child");
		assert.equal(result.timedOut, undefined);
		// The watcher consumed the exit sidecar: the result carries the question as the child's ping.
		assert.equal(result.ping?.message, WAIT_QUESTION, "the run ended as needs input at the reply deadline");
		assert.equal(result.exitCode, 0);
	});
});
