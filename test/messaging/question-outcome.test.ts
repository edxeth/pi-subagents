import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { liveMembers } from "../../src/jobs/background-job-group.ts";
import { findJob, reopenJobAdmission, stopAllJobs } from "../../src/jobs/background-jobs.ts";
import { startBashJob } from "../support/bash-jobs.ts";
import { JOB_STOP_BACKSTOP_MS } from "../../src/jobs/background-jobs-session-end.ts";
import type { ForcedExitJobs } from "../../src/messaging/questions/forced-exit.ts";
import { installQuestionOutcome } from "../../src/messaging/questions/question-outcome.ts";
import { PS_IDENTITY_ARGS, readProcessRows, readProcessTableWithPs } from "../../src/process/process-table.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listPendingLetters,
	takeReceipt,
	writeLetter,
	writeReceipt,
} from "../../src/messaging/inbox.ts";
import {
	answerLetters,
	type Child,
	drive,
	exitedPid,
	loadChild,
	mockForcedExitTimer,
	PAST_FORCED_EXIT_MS,
	QUESTION,
	sidecar,
	textOf,
} from "../support/child-question.ts";
import { assert, createDeferred, createTestDir, describe, it, waitUntil } from "../support/index.ts";
import { commandContext, extensionContext, recordingUi, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { assistantMessage } from "../support/agent-loop-messages.ts";
import {
	agentEndEvent,
	agentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionShutdownEvent,
	sessionStartEvent,
} from "../support/extension-events.ts";

const ASK_AND_END = { PI_SUBAGENT_PARENT_PID: exitedPid() };

const AUTO_EXIT = { PI_SUBAGENT_AUTO_EXIT: "1" };

function report(text: string) {
	return { ...assistantMessage("stop"), content: [{ type: "text" as const, text }] };
}

function endTurn(child: Child, text = "Report: the import is done.") {
	const message = report(text);
	child.recorder.emit(messageEndEvent(message), extensionContext());
	child.recorder.emit(agentEndEvent([message]), extensionContext());
	child.recorder.emit({ type: "agent_settled", aborted: false }, extensionContext());
}

function takeOver(child: Child) {
	child.recorder.emit(agentStartEvent(), extensionContext());
	child.recorder.emit(inputEvent(undefined), extensionContext());
}

async function autoExit(child: Child) {
	const command = child.recorder.commands.get("auto-exit");
	assert.ok(command);
	await command.handler("", commandContext());
}

async function askLive(t: TestContext, child: Child) {
	const ids: string[] = [];
	await drive(t, child.ask({}), () => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")));
	assert.equal(ids.length, 1);

	return ids[0];
}

async function askLiveOnRealTimers(child: Child) {
	const ids: string[] = [];
	const parent = setInterval(() => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")), 5);

	try {
		await child.ask({});
	} finally {
		clearInterval(parent);
	}

	assert.equal(ids.length, 1);

	return ids[0];
}

async function waitForReceipt(inbox: string, id: string) {
	const deadline = Date.now() + 3000;

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${id}`);
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature; real timers run here
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function startTestJob(t: TestContext, command: string) {
	const dir = createTestDir();

	t.after(async () => {
		reopenJobAdmission();
		await stopAllJobs();
	});

	return startBashJob({ command, cwd: dir, logPathFor: (id) => join(dir, `${id}.log`), onEnd: () => {} });
}

function startTermImmuneJob(t: TestContext) {
	return startTestJob(t, "trap '' TERM; sleep 30 & wait");
}

function outcomeWithJobs(t: TestContext, stopForExit: () => Promise<void>) {
	const reopen = t.mock.fn();
	const exit = t.mock.fn<(code: number) => void>();

	const jobs: ForcedExitJobs = {
		any: () => true,
		stopForExit,
		reopen,
		stopBackstopMs: JOB_STOP_BACKSTOP_MS,
	};

	const deps = {
		writeExitSignal: () => "accepted" as const,
		requestShutdown: () => {},
		getOutputTokens: () => 0,
		jobs,
		exit,
	};

	const outcome = installQuestionOutcome(new ExtensionRecorder().api, deps, { autoExit: true, isInteractive: true });

	outcome.askAndEnd({ id: "m-0a0b0c0d", body: QUESTION }, "the parent waits for this child", { shutdown: () => {} });

	return { outcome, reopen, exit };
}

async function claimQuestion(parentInbox: string) {
	const deadline = Date.now() + 3000;

	for (;;) {
		const [name] = listPendingLetters(parentInbox);
		const claimed = name ? claimLetter(parentInbox, name) : undefined;

		if (claimed) return claimed.id;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for a question in ${parentInbox}`);
		// oxlint-disable-next-line no-await-in-loop -- Polling is sequential by nature; real timers run here
		await new Promise((resolve) => setImmediate(resolve));
	}
}

async function parentWrites(child: Child, body: string, replyTo: string, kind: "note" | "question" = "note") {
	const inbox = inboxPathForSession(child.sessionFile);
	const id = createLetterId();
	const from = { inbox: child.parentInbox, name: "root", agent: "", cwd: "/repo" };
	writeLetter(inbox, { id, kind, body, replyTo, sentAt: Date.now(), from });

	return waitForReceipt(inbox, id);
}

void describe("ask and end: the forced-exit backstop (ADR 0006, Questions; ported from caller_ping)", () => {
	void it("replaces an earlier error outcome with needs input", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: ASK_AND_END });
		writeFileSync(`${child.sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "provider down" }));

		await drive(t, child.ask({}));

		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
	});

	void it("records the output tokens of the run so far and asks Pi to shut the session down", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: ASK_AND_END });
		child.recorder.emit(messageEndEvent(assistantMessage("stop", undefined, 11)), extensionContext());

		await drive(t, child.ask({}));
		t.mock.timers.tick(0);

		assert.equal(child.shutdowns(), 1);
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 11 });
	});

	void it("arms one forced exit; a second question is refused and never stacks a timer", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: ASK_AND_END });

		await drive(t, child.ask({}));
		await assert.rejects(drive(t, child.ask({ message: "Again?" })), /is still open/);
		await assert.rejects(drive(t, child.ask({ message: "Again?" })), /is still open/);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.deepEqual(
			child.exit.mock.calls.map((call) => call.arguments),
			[[0]],
		);
	});

	void it("stops the child's background jobs before the forced exit, also a job that ignores SIGTERM", async (t) => {
		const job = startTermImmuneJob(t);
		const exited = createDeferred<{ jobKnown: boolean }>();

		const child = loadChild(t, {
			env: ASK_AND_END,
			exit: () => exited.resolve({ jobKnown: findJob(job.id) !== undefined }),
		});

		await child.ask({});
		const atExit = await exited.promise;
		const rows = readProcessRows(await readProcessTableWithPs(PS_IDENTITY_ARGS));

		assert.equal(child.exit.mock.callCount(), 1);
		assert.equal(atExit.jobKnown, false, "the session's stop of its jobs completed before the exit");
		assert.ok(rows && job.pid !== undefined);
		assert.deepEqual(liveMembers(rows, job.pid, Date.now()), [], "nothing of the job runs after the exit");
	});

	void it("refuses a job start while the forced exit stops the jobs", async (t) => {
		const signalled = join(createTestDir(), "term-received");
		const job = startTestJob(t, `trap 'echo > ${signalled}' TERM; while :; do sleep 1 & wait; done`);
		const exited = createDeferred<void>();
		const child = loadChild(t, { env: ASK_AND_END, exit: () => exited.resolve() });

		await child.ask({});
		await waitUntil(() => existsSync(signalled), "the forced exit's SIGTERM to the job", 10_000);
		assert.equal(child.exit.mock.callCount(), 0, "the stop is still running");
		assert.throws(() => startTestJob(t, "sleep 30"), /this session is ending and stops its background jobs/);

		await exited.promise;
		assert.equal(findJob(job.id), undefined);
	});

	void it("arms the exit for an outcome already recorded, and never claims its question was recorded", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: ASK_AND_END });
		writeFileSync(`${child.sessionFile}.exit`, JSON.stringify({ type: "done", outputTokens: 3 }));

		const text = textOf(await drive(t, child.ask({})));

		assert.equal(
			text,
			"A final outcome was already recorded for this session; it is closing now. Make no more tool calls.",
		);
		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 3 });
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 1);
	});

	void it("cancels the forced exit when the operator takes over after it was armed", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, ...AUTO_EXIT } });

		await drive(t, child.ask({}));
		takeOver(child);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);

		assert.equal(child.exit.mock.callCount(), 0);
		assert.equal(sidecar(child.sessionFile)?.type, "ping", "the outcome stays recorded");
	});

	void it("keeps the exit cancelled on a second takeover input; /auto-exit re-arms it only for a recorded outcome", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, ...AUTO_EXIT } });

		await drive(t, child.ask({}));
		takeOver(child);
		child.recorder.emit(inputEvent(undefined), extensionContext());
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 0);

		await autoExit(child);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.deepEqual(
			child.exit.mock.calls.map((call) => call.arguments),
			[[0]],
		);

		const fresh = loadChild(t, { env: AUTO_EXIT });
		takeOver(fresh);
		await autoExit(fresh);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(fresh.exit.mock.callCount(), 0);
		assert.equal(child.exit.mock.callCount(), 1);
	});

	void it("notifies and arms nothing when /auto-exit runs while auto-exit is on", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		const notifications: string[] = [];
		const command = child.recorder.commands.get("auto-exit");
		assert.ok(command);

		await command.handler(
			"",
			commandContext({ ui: recordingUi({ notify: (message) => notifications.push(message) }) }),
		);

		assert.deepEqual(notifications, ["Auto-exit is already enabled."]);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 0);
	});

	void it("with the operator holding the pane, writes no outcome while the pane stays open (the parent closes a pane at any record); /auto-exit writes it and exits", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, ...AUTO_EXIT } });
		takeOver(child);

		const result = await drive(t, child.ask({}));

		assert.match(
			textOf(result),
			/The operator holds this session, so it stays open; when the session ends, your question is the outcome/,
		);
		assert.equal(sidecar(child.sessionFile), undefined, "a record now would close the pane");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(child.exit.mock.callCount(), 0);

		await autoExit(child);
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.exit.mock.callCount(), 1);
	});

	void it("in an attended interactive child (no auto-exit), leaves the pane open and writes the question as the outcome when the session ends", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, PI_SUBAGENT_SURFACE: "pane-1" } });

		await drive(t, child.ask({}));
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);

		assert.equal(sidecar(child.sessionFile), undefined, "no record while the pane is open");
		assert.equal(child.shutdowns(), 0);
		assert.equal(child.exit.mock.callCount(), 0);

		child.recorder.emit(sessionShutdownEvent(), extensionContext());
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
	});
});

void describe("the open-question check at the end of a run (ADR 0006, Terminal outcome precedence)", () => {
	void it("a normal end of an auto-exit run with a live question open records needs input with the last report", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		endTurn(child, "Imported 40 of 41 tables; the schema table waits for the answer.");

		assert.deepEqual(sidecar(child.sessionFile), {
			type: "ping",
			name: "scout",
			message: `${QUESTION}\n\nLast report before the run ended:\nImported 40 of 41 tables; the schema table waits for the answer.`,
			outputTokens: 0,
		});
	});

	void it("a normal end with no open question records done", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });

		endTurn(child);

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});

	void it("subagent_done with a live question open ends the run as needs input and says so", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);
		await askLive(t, child);
		child.recorder.emit(messageEndEvent(report("Partial report.")), extensionContext());
		const done = child.recorder.tools.get("subagent_done");
		assert.ok(done);

		const result = await done.execute("done", {}, undefined, undefined, toolContext());

		assert.equal(
			textOf(result),
			'Your question to your parent is still open, so this run ends as "needs input". Shutting down subagent session.',
		);
		assert.equal(
			sidecar(child.sessionFile)?.message,
			`${QUESTION}\n\nLast report before the run ended:\nPartial report.`,
		);
	});

	void it("a background child's settled run records needs input", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);
		await askLive(t, child);

		child.recorder.emit(messageEndEvent(report("Half done.")), extensionContext());
		child.recorder.emit({ type: "agent_settled", aborted: false }, extensionContext());

		assert.equal(sidecar(child.sessionFile)?.message, `${QUESTION}\n\nLast report before the run ended:\nHalf done.`);
	});

	void it("a background child's run stopped by an abort is no normal end: it records nothing", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);
		await askLive(t, child);

		child.recorder.emit({ type: "agent_settled", aborted: true }, extensionContext());

		assert.equal(sidecar(child.sessionFile), undefined);
	});

	void it("never runs after a shutdown: the kill's done stays, and a late end records nothing", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		child.recorder.emit(sessionShutdownEvent(), extensionContext());
		endTurn(child);

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});

	void it("never runs after a shutdown of a background child, also when Pi settles afterwards", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t);
		await askLive(t, child);

		child.recorder.emit(sessionShutdownEvent(), extensionContext());
		child.recorder.emit({ type: "agent_settled", aborted: false }, extensionContext());

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});

	void it("does not run while the operator holds the pane; /auto-exit brings it back", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);
		takeOver(child);

		endTurn(child);
		assert.equal(sidecar(child.sessionFile), undefined, "no automatic outcome while the operator holds the pane");

		await autoExit(child);
		child.recorder.emit(agentStartEvent(), extensionContext());
		endTurn(child);
		assert.equal(sidecar(child.sessionFile)?.type, "ping");
	});

	void it("a parent's reply with reply_to closes the question when the child shows it", async (t) => {
		const answered = loadChild(t, { env: AUTO_EXIT });
		answered.start();
		answered.recorder.emit(agentStartEvent(), extensionContext());
		const id = await askLiveOnRealTimers(answered);

		const shown = await parentWrites(answered, "Use v2.", id);
		assert.equal(shown.verdict, "accepted");
		endTurn(answered);
		assert.deepEqual(sidecar(answered.sessionFile), { type: "done", outputTokens: 0 }, "the question was answered");
	});

	void it("a reply the child shows before its question call returns closes the question, and the call does not reopen it", async (t) => {
		const child = loadChild(t, { env: AUTO_EXIT });
		child.start();
		child.recorder.emit(agentStartEvent(), extensionContext());
		const asking = child.ask({});
		const id = await claimQuestion(child.parentInbox);
		const shown = await parentWrites(child, "Use v2.", id);
		assert.equal(shown.verdict, "accepted");
		writeReceipt(child.parentInbox, { id, verdict: "accepted", detail: "idle" });

		assert.match(textOf(await asking), new RegExp(`^Accepted by parent \\(idle\\)\\. Message id: ${id}\\.`));
		endTurn(child);
		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 }, "the question was answered");
	});

	void it("a reply the child's receiver drops leaves the question open", async (t) => {
		const child = loadChild(t, { env: AUTO_EXIT });
		child.start();
		child.recorder.emit(agentStartEvent(), extensionContext());
		const id = await askLiveOnRealTimers(child);

		const dropped = await parentWrites(child, "Use v2.", id, "question");
		assert.equal(dropped.verdict, "dropped");
		endTurn(child);
		assert.equal(sidecar(child.sessionFile)?.type, "ping", "a dropped reply is no answer");
	});

	void it("a reload keeps the run and its open question", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		child.recorder.emit({ type: "session_start", reason: "reload" }, extensionContext());
		endTurn(child);

		assert.equal(sidecar(child.sessionFile)?.type, "ping");
	});

	void it("a resumed session starts with no open question: the answer is in its task", async (t) => {
		mockForcedExitTimer(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		child.recorder.emit(sessionStartEvent(), extensionContext());
		endTurn(child, "Used v2, as the answer said. Imported 41 tables.");

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});
});

void describe("the forced exit of a child with background jobs (ADR 0007 item 8)", () => {
	void it("exits once the stop of the jobs settles, and the backstop never exits again", async (t) => {
		mockForcedExitTimer(t);
		const stop = createDeferred<void>();
		const { exit } = outcomeWithJobs(t, () => stop.promise);

		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(exit.mock.callCount(), 0, "the exit waits for the stop");
		stop.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(exit.mock.callCount(), 1);
		t.mock.timers.tick(JOB_STOP_BACKSTOP_MS);
		assert.equal(exit.mock.callCount(), 1, "the backstop was cleared");
	});

	void it("exits at the backstop when the stop of the jobs does not settle", (t) => {
		mockForcedExitTimer(t);
		const { exit } = outcomeWithJobs(t, () => new Promise<void>(() => {}));

		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		t.mock.timers.tick(JOB_STOP_BACKSTOP_MS - 10);
		assert.equal(exit.mock.callCount(), 0);
		t.mock.timers.tick(10);
		assert.equal(exit.mock.callCount(), 1);
	});

	void it("an operator takeover during the stop keeps the session open and lets jobs start again", async (t) => {
		mockForcedExitTimer(t);
		const stop = createDeferred<void>();
		const { outcome, reopen, exit } = outcomeWithJobs(t, () => stop.promise);

		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		outcome.suppressForcedExit();
		t.mock.timers.tick(JOB_STOP_BACKSTOP_MS);
		assert.equal(reopen.mock.callCount(), 0, "job starts stay refused while the stop runs");
		stop.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(exit.mock.callCount(), 0);
		assert.equal(reopen.mock.callCount(), 1);
	});
});
