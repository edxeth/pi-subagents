import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { describe, it, type TestContext } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { publishLetter } from "../../src/messaging/message-sender.ts";
import { readAnswerWaitSidecar } from "../../src/messaging/questions/answer-wait-sidecar.ts";
import { createLetterId, inboxPathForSession, takeReceipt } from "../../src/messaging/inbox.ts";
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
import { assert } from "../support/index.ts";

const IDLE_TIMEOUT_SECONDS = 2;

const ANSWER = "Use schema v2.";

const NOTE = "FYI: the staging database is back.";

const REQUEST = "Stop waiting for a moment: check the staging database, then wait for my answer again.";

const WAKE_MS = 10_000;

const PARENT_GONE_MS = 12_000;

const SIGTERM_EXIT_CODE = 143;

const START_MS = 30_000;

const PROMPT_EXIT_MS = 3_000;

const RUN_END_MS = 30_000;

function outline(request: string) {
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

async function waitUntil(done: () => boolean, ms: number, what: string) {
	const deadline = Date.now() + ms;

	while (!done()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

async function waitStarted(child: WaitChild, count: number) {
	await waitUntil(() => child.waitsStarted().length >= count, START_MS, `wait call ${count} running`);
}

async function exitWithin(child: WaitChild, ms: number, what: string) {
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

async function askingChild(t: TestContext, replyDeadlineSeconds: number, options: WaitChildOptions = {}) {
	const child = startWaitChild(replyDeadlineSeconds, options);
	const sent: string[] = [];
	const parent = setInterval(() => sent.push(...answerLetters(child.parentInbox, "accepted", "idle")), 20);
	t.after(() => {
		clearInterval(parent);
		child.process.kill("SIGKILL");

		if (options.detached && child.process.pid !== undefined) {
			try {
				process.kill(-child.process.pid, "SIGKILL");
			} catch {}
		}
	});
	await waitUntil(() => sent.length > 0, START_MS, "the question letter");

	return { child, id: sent[0], sent };
}

async function requestDuringWait(t: TestContext, options: WaitChildOptions) {
	const { child, id } = await askingChild(t, 60, options);
	await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
	await waitStarted(child, 1);
	const parent = { inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() };
	const to = { label: "scout", inbox: inboxPathForSession(child.sessionFile) };

	const note = createLetterId();
	publishLetter(to, parent, { kind: "note", body: NOTE, replyTo: undefined }, note);
	await waitUntil(() => takeReceipt(to.inbox, note) !== undefined, WAKE_MS, "the receipt of the note");
	assert.equal(child.requests().length, 2, "a note does not end the wait");

	publishLetter(to, parent, { kind: "request", body: REQUEST, replyTo: undefined }, createLetterId());
	await waitUntil(() => child.requests().length >= 3, WAKE_MS, "the model request after the request letter");
	const woken = child.requests()[2];
	assert.match(woken, /A request from your parent arrived while you waited/);
	assert.match(woken, new RegExp(`Your question ${id} stays open`));
	assert.ok(woken.includes(NOTE), "the note that waited comes with the wake");

	await waitUntil(() => child.requests().length >= (options.waits ?? 1) + 1, WAKE_MS, "the last wait call");
	await waitStarted(child, options.waits ?? 1);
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
		await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
		await waitStarted(child, 1);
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
		await waitStarted(child, 1);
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
			await waitStarted(child, 1);
			const parent = { inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() };
			const to = { label: "scout", inbox: inboxPathForSession(child.sessionFile) };
			publishLetter(to, parent, { kind: "note", body: ANSWER, replyTo: id }, createLetterId());

			await waitUntil(() => child.requests().length >= 5, WAKE_MS, "the second wait call");
			const asked = child.requests()[3];
			assert.ok(asked.includes(INTERIM_REPORT) && asked.includes(CUTOFF_NOTE), "the cutoff's request holds the note");
			await waitUntil(() => sent.length >= 2, WAKE_MS, "the second question's letter");
			assert.equal(child.sidecar(), undefined, "a continuing run has no terminal verdict");
			const second = sent[1];
			await waitStarted(child, 2);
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
		await waitStarted(child, 1);
		const signalledAt = Date.now();
		child.process.kill("SIGTERM");
		const exit = await exitWithin(child, PROMPT_EXIT_MS, "after SIGTERM");

		assert.ok(exit.at - signalledAt < PROMPT_EXIT_MS, `exited ${exit.at - signalledAt} ms after SIGTERM`);
		assert.equal(exit.code, SIGTERM_EXIT_CODE, child.stderr());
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
		const replyDeadlineSeconds = 2 * IDLE_TIMEOUT_SECONDS + 2;

		const { child } = await askingChild(t, replyDeadlineSeconds, {
			idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
			detached: true,
		});

		await waitUntil(() => child.requests().length >= 2, START_MS, "the wait call");
		await waitUntil(() => readAnswerWaitSidecar(child.sessionFile) !== undefined, PROMPT_EXIT_MS, "the declared wait");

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
				restartForTimeoutWrapUp: refuseWrapUpRestart,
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
		assert.equal(result.ping?.message, WAIT_QUESTION, "the run ended as needs input at the reply deadline");
		assert.equal(result.exitCode, 0);
	});
});
