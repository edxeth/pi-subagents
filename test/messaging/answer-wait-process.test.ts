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
import { assert, createDeferred } from "../support/index.ts";
import { pollUntil } from "../support/poll-until.ts";

const IDLE_TIMEOUT_SECONDS = 2;

const ANSWER = "Use schema v2.";

const NOTE = "FYI: the staging database is back.";

const REQUEST = "Stop waiting for a moment: check the staging database, then wait for my answer again.";

const SIGTERM_EXIT_CODE = 143;

const DEADLINE_PAST_THE_TEST_LIMIT_SECONDS = 3600;

const POLLS_PAST_IDLE_BUDGET = IDLE_TIMEOUT_SECONDS + 3;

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

function whileRunning<Found>(t: TestContext, child: WaitChild, read: () => Found | false | undefined, what: string) {
	return pollUntil(
		t,
		() => {
			const found = read();
			const { exitCode, signalCode } = child.process;

			assert.ok(
				found || (exitCode === null && signalCode === null),
				`the pi -p child exited (${exitCode ?? signalCode}) before ${what}; stderr: ${child.stderr()}`,
			);

			return found;
		},
		what,
	);
}

async function waitStarted(t: TestContext, child: WaitChild, count: number) {
	await whileRunning(t, child, () => child.waitsStarted().length >= count, `wait call ${count} running`);
}

async function askingChild(t: TestContext, replyDeadlineSeconds: number, options: WaitChildOptions = {}) {
	const child = startWaitChild(replyDeadlineSeconds, options);
	const sent: string[] = [];
	const parent = setInterval(() => sent.push(...answerLetters(child.parentInbox, "accepted", "idle")), 20);
	t.signal.addEventListener("abort", () => {
		if (child.process.exitCode === null && child.process.signalCode === null)
			t.diagnostic(`the pi -p child still runs; stderr: ${child.stderr()}`);
	});
	t.after(() => {
		clearInterval(parent);
		child.process.kill("SIGKILL");

		if (options.detached && child.process.pid !== undefined) {
			try {
				process.kill(-child.process.pid, "SIGKILL");
			} catch {}
		}
	});
	await whileRunning(t, child, () => sent.length > 0, "the question letter");

	return { child, id: sent[0], sent };
}

async function requestDuringWait(t: TestContext, options: WaitChildOptions) {
	const { child, id } = await askingChild(t, DEADLINE_PAST_THE_TEST_LIMIT_SECONDS, options);
	await whileRunning(t, child, () => child.requests().length >= 2, "the wait call");
	await waitStarted(t, child, 1);
	const parent = { inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() };
	const to = { label: "scout", inbox: inboxPathForSession(child.sessionFile) };

	const note = createLetterId();
	publishLetter(to, parent, { kind: "note", body: NOTE, replyTo: undefined }, note);
	await whileRunning(t, child, () => takeReceipt(to.inbox, note), "the receipt of the note");
	assert.equal(child.requests().length, 2, "a note does not end the wait");

	publishLetter(to, parent, { kind: "request", body: REQUEST, replyTo: undefined }, createLetterId());
	await whileRunning(t, child, () => child.requests().length >= 3, "the model request after the request letter");
	const woken = child.requests()[2];
	assert.match(woken, /A request from your parent arrived while you waited/);
	assert.match(woken, new RegExp(`Your question ${id} stays open`));
	assert.ok(woken.includes(NOTE), "the note that waited comes with the wake");

	await whileRunning(t, child, () => child.requests().length >= (options.waits ?? 1) + 1, "the last wait call");
	await waitStarted(t, child, options.waits ?? 1);
	publishLetter(to, parent, { kind: "note", body: ANSWER, replyTo: id }, createLetterId());
	const exit = await child.exited;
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
		const exit = await child.exited;

		assert.equal(exit.code, 0, child.stderr());
		assert.equal(exit.signal, null);
		const outcome = child.sidecar();
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, WAIT_QUESTION);
		assert.equal(child.requests().length, 2, "the model was not asked again after the deadline");
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "the deadline withdrew the declared wait");
	});

	void it("the parent's process exits during the wait: the child ends as needs input, long before its deadline", async (t) => {
		const parentProcess = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		t.after(() => parentProcess.kill("SIGKILL"));
		assert.ok(parentProcess.pid);
		const { child } = await askingChild(t, DEADLINE_PAST_THE_TEST_LIMIT_SECONDS, { parentPid: parentProcess.pid });
		await whileRunning(t, child, () => child.requests().length >= 2, "the wait call");
		await waitStarted(t, child, 1);
		parentProcess.kill("SIGKILL");
		await once(parentProcess, "exit");

		const exit = await child.exited;
		assert.equal(exit.code, 0, child.stderr());
		assert.equal(exit.signal, null);
		const outcome = child.sidecar();
		assert.equal(outcome?.type, "ping");
		assert.equal(outcome?.message, WAIT_QUESTION);
		assert.equal(child.requests().length, 2, "the model was not asked again");
	});

	for (const autoExit of [false, true]) {
		void it(`a question after the closing cutoff waits without an early verdict (auto-exit ${autoExit})`, async (t) => {
			const { child, id, sent } = await askingChild(t, DEADLINE_PAST_THE_TEST_LIMIT_SECONDS, {
				askAgainAfterCutoff: true,
				autoExit,
			});

			await whileRunning(t, child, () => child.requests().length >= 2, "the wait call");
			await waitStarted(t, child, 1);
			const parent = { inbox: child.parentInbox, name: "root", agent: "", cwd: process.cwd() };
			const to = { label: "scout", inbox: inboxPathForSession(child.sessionFile) };
			publishLetter(to, parent, { kind: "note", body: ANSWER, replyTo: id }, createLetterId());

			await whileRunning(t, child, () => child.requests().length >= 5, "the second wait call");
			const asked = child.requests()[3];
			assert.ok(asked.includes(INTERIM_REPORT) && asked.includes(CUTOFF_NOTE), "the cutoff's request holds the note");
			await whileRunning(t, child, () => sent.length >= 2, "the second question's letter");
			assert.equal(child.sidecar(), undefined, "a continuing run has no terminal verdict");
			const second = sent[1];
			await waitStarted(t, child, 2);
			publishLetter(to, parent, { kind: "note", body: "Users first.", replyTo: second }, createLetterId());

			const exit = await child.exited;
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

	void it("SIGTERM ends the wait and the child, long before the reply deadline", async (t) => {
		const { child } = await askingChild(t, DEADLINE_PAST_THE_TEST_LIMIT_SECONDS, {
			idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
		});

		await whileRunning(t, child, () => child.requests().length >= 2, "the wait call");
		await waitStarted(t, child, 1);
		child.process.kill("SIGTERM");
		const exit = await child.exited;

		assert.equal(exit.code, SIGTERM_EXIT_CODE, child.stderr());
		assert.equal(child.sidecar()?.type, "done");
		assert.equal(readAnswerWaitSidecar(child.sessionFile), undefined, "the stop withdrew the declared wait");
	});

	void it("declares its wait to the real parent watcher, which lets it outlive its idle budget", async (t) => {
		const { child, id } = await askingChild(t, DEADLINE_PAST_THE_TEST_LIMIT_SECONDS, {
			idleTimeoutSeconds: IDLE_TIMEOUT_SECONDS,
			detached: true,
		});

		const declared = await whileRunning(t, child, () => readAnswerWaitSidecar(child.sessionFile), "the declared wait");
		assert.equal(declared.questionId, id);
		assert.equal(declared.runStartedAt, child.startedAt, "the record names the run the parent started");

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
		const stopWatching = new AbortController();
		const idleBudgetSpent = createDeferred<void>();
		let polls = 0;

		const watched = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess(_running, signal) {
					signals.push(signal);
					child.process.kill(signal);
				},
			},
			stopWatching.signal,
			{
				onPoll() {
					polls += 1;

					if (polls === POLLS_PAST_IDLE_BUDGET) idleBudgetSpent.resolve();
				},
			},
		);

		await Promise.race([idleBudgetSpent.promise, watched]);
		assert.deepEqual(signals, [], "the watcher never stopped the waiting child");
		assert.equal(child.process.exitCode, null, "the child still waits");
		stopWatching.abort();
		await watched;
	});
});
