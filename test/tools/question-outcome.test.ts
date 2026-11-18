import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { liveMembers } from "../../src/runtime/background-job-group.ts";
import { findJob, reopenJobAdmission, startJob, stopAllJobs } from "../../src/runtime/background-jobs.ts";
import type { ForcedExitJobs } from "../../src/runtime/background-jobs-session-end.ts";
import { installQuestionOutcome, JOB_STOP_BACKSTOP_MS } from "../../src/tools/question-outcome.ts";
import { PS_IDENTITY_ARGS, readProcessRows, readProcessTableWithPs } from "../../src/runtime/process-group-liveness.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listPendingLetters,
	type Receipt,
	takeReceipt,
	writeLetter,
	writeReceipt,
} from "../../src/session/inbox.ts";
import {
	answerLetters,
	type Child,
	drive,
	exitedPid,
	loadChild,
	mockExit,
	PAST_FORCED_EXIT_MS,
	QUESTION,
	sidecar,
	textOf,
} from "../support/child-question.ts";
import { assert, createDeferred, createTestDir, describe, it } from "../support/index.ts";
import { commandContext, extensionContext, recordingUi, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { assistantMessage } from "./agent-loop-messages.ts";
import {
	agentEndEvent,
	agentStartEvent,
	inputEvent,
	messageEndEvent,
	sessionShutdownEvent,
	sessionStartEvent,
} from "./extension-events.ts";

/**
 * The "needs input" outcome of a child's question (ADR 0006, "Questions" and
 * "Terminal outcome precedence"; `src/tools/question-outcome.ts`), through the
 * real child extension: the ask-and-end backstop and its operator-takeover
 * rules (ported from the `caller_ping` suite it replaces), and the
 * open-question check at the end of a run.
 */

const ASK_AND_END = { PI_SUBAGENT_PARENT_PID: exitedPid() };

const AUTO_EXIT = { PI_SUBAGENT_AUTO_EXIT: "1" };

/** An assistant message that ends a turn with `text` as the report. */
function report(text: string) {
	return { ...assistantMessage("stop"), content: [{ type: "text" as const, text }] };
}

/** End a turn of an auto-exit child normally: the model's last message is `text`. */
function endTurn(child: Child, text = "Report: the import is done.") {
	const message = report(text);
	child.recorder.emit(messageEndEvent(message), extensionContext());
	child.recorder.emit(agentEndEvent([message]), extensionContext());
	child.recorder.emit({ type: "agent_settled", aborted: false }, extensionContext());
}

/** Operator input in the pane during a run: the operator takes the session over. */
function takeOver(child: Child) {
	child.recorder.emit(agentStartEvent(), extensionContext());
	child.recorder.emit(inputEvent(undefined), extensionContext());
}

async function autoExit(child: Child) {
	const command = child.recorder.commands.get("auto-exit");
	assert.ok(command);
	await command.handler("", commandContext());
}

/** Ask a live question (the parent accepts it); returns its id. */
async function askLive(t: TestContext, child: Child): Promise<string> {
	const ids: string[] = [];
	await drive(t, child.ask({}), () => ids.push(...answerLetters(child.parentInbox, "accepted", "idle")));
	assert.equal(ids.length, 1);

	return ids[0];
}

/** Ask a live question on real timers: the fake parent accepts it from an interval. Returns its id. */
async function askLiveOnRealTimers(child: Child): Promise<string> {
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

async function waitForReceipt(inbox: string, id: string): Promise<Receipt> {
	const deadline = Date.now() + 3000;

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${id}`);
		// Polling is sequential by nature; real timers run here.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setImmediate(resolve));
	}
}

/** A job of this process for a test; the test's end reopens job starts and stops every job. */
function startTestJob(t: TestContext, command: string) {
	const dir = createTestDir();

	t.after(async () => {
		reopenJobAdmission();
		await stopAllJobs();
	});

	return startJob({ command, cwd: dir, logPathFor: (id) => join(dir, `${id}.log`), onEnd: () => {} });
}

/** A job whose shell and sleeper ignore SIGTERM: only the stop's SIGKILL, 2 s later, ends it. */
function startTermImmuneJob(t: TestContext) {
	return startTestJob(t, "trap '' TERM; sleep 30 & wait");
}

/** The question outcome alone, with `jobs` as the session's jobs; returns it and the jobs' reopen calls. */
function outcomeWithJobs(t: TestContext, stopForExit: () => Promise<void>) {
	const reopen = t.mock.fn();
	const jobs: ForcedExitJobs = { any: () => true, stopForExit, reopen };

	const deps = {
		writeExitSignal: () => "accepted" as const,
		requestShutdown: () => {},
		getOutputTokens: () => 0,
		jobs,
	};

	const outcome = installQuestionOutcome(new ExtensionRecorder().api, deps, { autoExit: true, isInteractive: true });

	outcome.askAndEnd(QUESTION, "the parent waits for this child", { shutdown: () => {} });

	return { outcome, reopen };
}

/** The parent's receiver, faked: claim the child's question as soon as it is written; returns its id. */
async function claimQuestion(parentInbox: string): Promise<string> {
	const deadline = Date.now() + 3000;

	for (;;) {
		const [name] = listPendingLetters(parentInbox);
		const claimed = name ? claimLetter(parentInbox, name) : undefined;

		if (claimed) return claimed.id;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for a question in ${parentInbox}`);
		// Polling is sequential by nature; real timers run here.
		// oxlint-disable-next-line no-await-in-loop
		await new Promise((resolve) => setImmediate(resolve));
	}
}

/** The parent writes a letter to the child's inbox, as its runtime does; returns the receipt the child's receiver writes. */
async function parentWrites(child: Child, body: string, replyTo: string): Promise<Receipt> {
	const inbox = inboxPathForSession(child.sessionFile);
	const id = createLetterId();
	const from = { inbox: child.parentInbox, name: "root", agent: "", cwd: "/repo" };
	writeLetter(inbox, { id, kind: "note", body, replyTo, sentAt: Date.now(), from });

	return waitForReceipt(inbox, id);
}

void describe("ask and end: the forced-exit backstop (ADR 0006, Questions; ported from caller_ping)", () => {
	void it("replaces an earlier error outcome with needs input", async (t) => {
		mockExit(t);
		const child = loadChild(t, { env: ASK_AND_END });
		writeFileSync(`${child.sessionFile}.exit`, JSON.stringify({ type: "error", errorMessage: "provider down" }));

		await drive(t, child.ask({}));

		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 0 });
	});

	// Ported from subagent-done's caller_ping case: the outcome carries the output tokens spent so far.
	void it("records the output tokens of the run so far and asks Pi to shut the session down", async (t) => {
		mockExit(t);
		const child = loadChild(t, { env: ASK_AND_END });
		child.recorder.emit(messageEndEvent(assistantMessage("stop", undefined, 11)), extensionContext());

		await drive(t, child.ask({}));
		t.mock.timers.tick(0);

		assert.equal(child.shutdowns(), 1);
		assert.deepEqual(sidecar(child.sessionFile), { type: "ping", name: "scout", message: QUESTION, outputTokens: 11 });
	});

	void it("arms one forced exit; a second question is refused and never stacks a timer", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t, { env: ASK_AND_END });

		await drive(t, child.ask({}));
		await assert.rejects(drive(t, child.ask({ message: "Again?" })), /is still open/);
		await assert.rejects(drive(t, child.ask({ message: "Again?" })), /is still open/);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.deepEqual(
			exit.mock.calls.map((call) => call.arguments),
			[[0]],
		);
	});

	// ADR 0007 item 8: jobs end with the session, and the forced exit skips the shutdown handlers that stop them.
	void it("stops the child's background jobs before the forced exit, also a job that ignores SIGTERM", async (t) => {
		const job = startTermImmuneJob(t);
		const exited = createDeferred<{ jobKnown: boolean }>();
		const exit = t.mock.method(process, "exit", () => exited.resolve({ jobKnown: findJob(job.id) !== undefined }));
		const child = loadChild(t, { env: ASK_AND_END });

		await child.ask({});
		const atExit = await exited.promise;
		const rows = readProcessRows(await readProcessTableWithPs(PS_IDENTITY_ARGS));

		assert.equal(exit.mock.callCount(), 1);
		assert.equal(atExit.jobKnown, false, "the session's stop of its jobs completed before the exit");
		assert.ok(rows && job.pid !== undefined);
		assert.deepEqual(liveMembers(rows, job.pid, Date.now()), [], "nothing of the job runs after the exit");
	});

	// A model that keeps calling tools during the stop cannot start a job the stop misses.
	void it("refuses a job start while the forced exit stops the jobs", async (t) => {
		const job = startTermImmuneJob(t);
		const exited = createDeferred<void>();
		const exit = t.mock.method(process, "exit", () => exited.resolve());
		const child = loadChild(t, { env: ASK_AND_END });

		await child.ask({});
		// Past the 750 ms delay: the stop of the SIGTERM-immune job waits for its SIGKILL at 2 s.
		await new Promise((resolve) => setTimeout(resolve, PAST_FORCED_EXIT_MS + 150));
		assert.equal(exit.mock.callCount(), 0, "the stop is still running");
		assert.throws(() => startTestJob(t, "sleep 30"), /this session is ending and stops its background jobs/);

		await exited.promise;
		assert.equal(findJob(job.id), undefined);
	});

	void it("arms the exit for an outcome already recorded, and never claims its question was recorded", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t, { env: ASK_AND_END });
		writeFileSync(`${child.sessionFile}.exit`, JSON.stringify({ type: "done", outputTokens: 3 }));

		const text = textOf(await drive(t, child.ask({})));

		assert.equal(
			text,
			"A final outcome was already recorded for this session; it is closing now. Make no more tool calls.",
		);
		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 3 });
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		// The done sidecar is durable: the parent reads outcomes only when the process exits.
		assert.equal(exit.mock.callCount(), 1);
	});

	void it("cancels the forced exit when the operator takes over after it was armed", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, ...AUTO_EXIT } });

		await drive(t, child.ask({}));
		takeOver(child);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);

		assert.equal(exit.mock.callCount(), 0);
		assert.equal(sidecar(child.sessionFile)?.type, "ping", "the outcome stays recorded");
	});

	void it("keeps the exit cancelled on a second takeover input; /auto-exit re-arms it only for a recorded outcome", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, ...AUTO_EXIT } });

		await drive(t, child.ask({}));
		takeOver(child);
		// A second operator input hits the already-disabled early return.
		child.recorder.emit(inputEvent(undefined), extensionContext());
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(exit.mock.callCount(), 0);

		await autoExit(child);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.deepEqual(
			exit.mock.calls.map((call) => call.arguments),
			[[0]],
		);

		// A fresh child that never asked: takeover, then /auto-exit arms nothing.
		const fresh = loadChild(t, { env: AUTO_EXIT });
		takeOver(fresh);
		await autoExit(fresh);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(exit.mock.callCount(), 1);
	});

	void it("notifies and arms nothing when /auto-exit runs while auto-exit is on", async (t) => {
		const exit = mockExit(t);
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
		assert.equal(exit.mock.callCount(), 0);
	});

	// ADR 0006, "Terminal outcome precedence", Operator takeover: no automatic outcome while the operator holds the pane.
	void it("with the operator holding the pane, records the outcome but neither shuts down nor exits; /auto-exit re-arms", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, ...AUTO_EXIT } });
		takeOver(child);

		const result = await drive(t, child.ask({}));

		assert.match(textOf(result), /The operator holds this session, so it stays open/);
		assert.equal(sidecar(child.sessionFile)?.type, "ping");
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(child.shutdowns(), 0);
		assert.equal(exit.mock.callCount(), 0);

		await autoExit(child);
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(exit.mock.callCount(), 1);
	});

	void it("in an attended interactive child (no auto-exit), records the outcome and leaves the pane open", async (t) => {
		const exit = mockExit(t);
		const child = loadChild(t, { env: { ...ASK_AND_END, PI_SUBAGENT_SURFACE: "pane-1" } });

		await drive(t, child.ask({}));
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);

		assert.equal(sidecar(child.sessionFile)?.type, "ping");
		assert.equal(child.shutdowns(), 0);
		assert.equal(exit.mock.callCount(), 0);
	});
});

void describe("the open-question check at the end of a run (ADR 0006, Terminal outcome precedence)", () => {
	void it("a normal end of an auto-exit run with a live question open records needs input with the last report", async (t) => {
		mockExit(t);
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
		mockExit(t);
		const child = loadChild(t, { env: AUTO_EXIT });

		endTurn(child);

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});

	// subagent_done exists in a background child without auto-exit.
	void it("subagent_done with a live question open ends the run as needs input and says so", async (t) => {
		mockExit(t);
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
		mockExit(t);
		const child = loadChild(t);
		await askLive(t, child);

		child.recorder.emit(messageEndEvent(report("Half done.")), extensionContext());
		child.recorder.emit({ type: "agent_settled", aborted: false }, extensionContext());

		assert.equal(sidecar(child.sessionFile)?.message, `${QUESTION}\n\nLast report before the run ended:\nHalf done.`);
	});

	void it("a background child's run stopped by an abort is no normal end: it records nothing", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		await askLive(t, child);

		child.recorder.emit({ type: "agent_settled", aborted: true }, extensionContext());

		assert.equal(sidecar(child.sessionFile), undefined);
	});

	// A cancel, a time-limit kill and SIGTERM all reach the child as session_shutdown (ADR 0006: never "needs input").
	void it("never runs after a shutdown: the kill's done stays, and a late end records nothing", async (t) => {
		mockExit(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		child.recorder.emit(sessionShutdownEvent(), extensionContext());
		endTurn(child);

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});

	void it("never runs after a shutdown of a background child, also when Pi settles afterwards", async (t) => {
		mockExit(t);
		const child = loadChild(t);
		await askLive(t, child);

		child.recorder.emit(sessionShutdownEvent(), extensionContext());
		child.recorder.emit({ type: "agent_settled", aborted: false }, extensionContext());

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});

	void it("does not run while the operator holds the pane; /auto-exit brings it back", async (t) => {
		mockExit(t);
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
		// The child's receiver polls and watches on real timers.
		const answered = loadChild(t, { env: AUTO_EXIT });
		answered.start();
		// The child is in its run when the reply arrives, so its receiver shows the reply as a steer.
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
		// The parent's receiver claims the question and its model answers before the question's receipt reaches the child.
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

		const dropped = await parentWrites(child, "x".repeat(2049), id);
		assert.equal(dropped.verdict, "dropped");
		endTurn(child);
		assert.equal(sidecar(child.sessionFile)?.type, "ping", "a dropped reply is no answer");
	});

	// A resume is a new process with the answer in its task; a /reload keeps the run and its question.
	void it("a reload keeps the run and its open question", async (t) => {
		mockExit(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		child.recorder.emit({ type: "session_start", reason: "reload" }, extensionContext());
		endTurn(child);

		assert.equal(sidecar(child.sessionFile)?.type, "ping");
	});

	void it("a resumed session starts with no open question: the answer is in its task", async (t) => {
		mockExit(t);
		const child = loadChild(t, { env: AUTO_EXIT });
		await askLive(t, child);

		child.recorder.emit(sessionStartEvent(), extensionContext());
		endTurn(child, "Used v2, as the answer said. Imported 41 tables.");

		assert.deepEqual(sidecar(child.sessionFile), { type: "done", outputTokens: 0 });
	});
});

void describe("the forced exit of a child with background jobs (ADR 0007 item 8)", () => {
	void it("exits once the stop of the jobs settles, and the backstop never exits again", async (t) => {
		const exit = mockExit(t);
		const stop = createDeferred<void>();
		outcomeWithJobs(t, () => stop.promise);

		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		assert.equal(exit.mock.callCount(), 0, "the exit waits for the stop");
		stop.resolve();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(exit.mock.callCount(), 1);
		t.mock.timers.tick(JOB_STOP_BACKSTOP_MS);
		assert.equal(exit.mock.callCount(), 1, "the backstop was cleared");
	});

	void it("exits at the backstop when the stop of the jobs does not settle", (t) => {
		const exit = mockExit(t);
		outcomeWithJobs(t, () => new Promise<void>(() => {}));

		// The stop starts 750 ms after the outcome; the backstop runs JOB_STOP_BACKSTOP_MS from then.
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);
		t.mock.timers.tick(JOB_STOP_BACKSTOP_MS - 10);
		assert.equal(exit.mock.callCount(), 0);
		t.mock.timers.tick(10);
		assert.equal(exit.mock.callCount(), 1);
	});

	void it("an operator takeover during the stop keeps the session open and lets jobs start again", async (t) => {
		const exit = mockExit(t);
		const stop = createDeferred<void>();
		const { outcome, reopen } = outcomeWithJobs(t, () => stop.promise);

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
