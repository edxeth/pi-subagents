import type { TestContext } from "node:test";
import {
	type AgentBeforeSettleEvent,
	type ExtensionContext,
	SessionManager,
	type TerminalInputHandler,
} from "@earendil-works/pi-coding-agent";
import { installAttentionAlerts } from "../attention-alerts.ts";
import type { OwnJobsAlertDetails } from "../own-job-alerts.ts";
import { loadProcessTools } from "../background-job-group.ts";
import { admitJob, type BackgroundJob, noteJobOutput, notify, stopAllJobs } from "../background-jobs.ts";
import { installDurableTurn } from "../durable-turn.ts";
import { startObservationTask } from "../observation-ledger.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import {
	type ExtensionContextOverrides,
	extensionContext,
	recordingUi,
} from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { runningChild, writeState } from "../../../test/support/idle-alert-polls.ts";
import { resetSubagentStateForTest } from "../../../test/support/project.ts";
import type { RunningSubagent } from "../../types.ts";

const T0 = 1_800_000_000_000;

const SECOND = 1000;

const MINUTE = 60 * SECOND;

const POLL_MS = 2000;

let jobNumber = 0;

function ownJob(overrides: Partial<BackgroundJob> = {}, shellExited = false) {
	jobNumber += 1;

	const job: BackgroundJob = {
		id: `j-${jobNumber.toString(16)}`,
		title: "Deploy wait",
		command: "sleep 3600",
		cwd: "/",
		logPath: join(createTestDir(), "job.log"),
		startedAt: T0,
		state: "running",
		logCuts: 0,
		...overrides,
	};

	admitJob({
		job,
		stop: () => {},
		ended: new Promise(() => {}),
		shellExited,
		stopAfterScan: false,
		stopWatch: () => {},
		processTools: loadProcessTools,
		forgetRecord: () => {},
	});

	return job;
}

interface OwnAlert {
	at: number;
	text: string;
	triggerTurn: unknown;
	details: OwnJobsAlertDetails;
}

function isOwnJobsDetails(value: unknown): value is OwnJobsAlertDetails {
	return value instanceof Object && "reason" in value && value.reason === "own-jobs";
}

function textOf(content: ExtensionRecorder["sentMessages"][number]["message"]["content"]) {
	return Array.isArray(content) ? content.map((part) => ("text" in part ? part.text : "")).join("") : content;
}

function ownAlertsOf(recorder: ExtensionRecorder) {
	return recorder.sentMessages.flatMap((sent) => {
		const details = sent.message.details;

		if (!isOwnJobsDetails(details)) return [];

		return [
			{
				at: 0,
				text: textOf(sent.message.content),
				triggerTurn: sent.options?.triggerTurn,
				details,
			} satisfies OwnAlert,
		];
	});
}

function rootSession(
	t: TestContext,
	limitSeconds = "60",
	mode: "tui" | "print" = "tui",
	overrides: ExtensionContextOverrides = {},
) {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
	process.env.PI_SUBAGENT_IDLE_ALERT = limitSeconds;
	startObservationTask(undefined);
	const recorder = new ExtensionRecorder();

	if (mode === "print") installDurableTurn(recorder.api);
	installAttentionAlerts(recorder.api, POLL_MS);
	const ctx = extensionContext({ mode, ...overrides });
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	// WARNING: an instance left running answers the next test's job and roster changes and spends its alert budget.
	t.after(() => recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx));
	const alertedAt: number[] = [];

	const elapse = (ms: number) => {
		for (let passed = 0; passed < ms; passed += POLL_MS) {
			t.mock.timers.tick(POLL_MS);

			while (alertedAt.length < ownAlertsOf(recorder).length) alertedAt.push(Date.now() - T0);
		}
	};

	return { recorder, ctx, elapse, alertedAt, alerts: () => ownAlertsOf(recorder) };
}

function parkChild(child: RunningSubagent) {
	writeState(child, {
		state: "idle",
		since: Date.now(),
		updatedAt: Date.now(),
		lastActivityAt: Date.now(),
		jobs: [
			{ id: "j-c1", command: "sleep 3600", state: "running", startedAt: Date.now(), logPath: "/nonexistent/j-c1.log" },
		],
	});
}

function idleAlertsOf(recorder: ExtensionRecorder) {
	return recorder.sentMessages.flatMap((sent) => {
		const details = sent.message.details;

		if (!(details instanceof Object && "reason" in details && "alert" in details)) return [];

		if (details.reason !== "own-jobs" && details.reason !== "parked") return [];
		const subject = details.reason === "own-jobs" ? "own" : "name" in details ? String(details.name) : "?";

		return [{ subject, alert: details.alert, text: textOf(sent.message.content) }];
	});
}

void describe("own-job alerts: a root session parked on its own background jobs alerts itself", () => {
	afterEach(async () => {
		resetSubagentStateForTest();
		delete process.env.PI_SUBAGENT_IDLE_ALERT;
		delete process.env.PI_SUBAGENT_SESSION;
		await stopAllJobs();
	});

	void it("wakes an idle root after 1x, 3x and 9x its limit parked, and job output does not restart the count", (t) => {
		const job = ownJob();
		const root = rootSession(t);

		for (let minute = 0; minute < 12; minute++) {
			root.elapse(MINUTE);
			job.outputAt = Date.now();
			job.outputRevision = minute + 1;
			noteJobOutput(job);
		}

		assert.deepEqual(
			root.alertedAt,
			[MINUTE, 3 * MINUTE, 9 * MINUTE].map((ms) => ms + POLL_MS),
		);
		const [first] = root.alerts();
		assert.equal(first.triggerTurn, true, "it starts a turn of the idle session");
		assert.deepEqual([first.details.jobIds, first.details.alert, first.details.alertsPerTask], [[job.id], 1, 4]);
		assert.match(first.text, /^Your own background jobs: you have been parked for 1m \(the alert limit is 1m\)\.\n/);
		assert.match(first.text, new RegExp(`${job.id} \\(Deploy wait\\)  sleep 3600`));
		assert.match(
			first.text,
			/last output 2s ago; its last lines are not available\./,
			"a job that printed never reads as silent",
		);
		assert.ok(first.text.includes('exec_command({ action: "stop", id: "<job id>" }).'));
		assert.match(root.alerts()[2].text, /This is the last alert about your parked jobs\./);
	});

	void it("recalculates the first deadline for a new prompt even with the same running job", (t) => {
		ownJob({ timeLimitMs: 30 * SECOND });
		const root = rootSession(t);
		root.elapse(100 * SECOND);
		root.recorder.emit({ type: "input", text: "new task", source: "interactive" }, root.ctx);
		root.elapse(2 * MINUTE);
		assert.deepEqual(root.alertedAt, [90 * SECOND, 100 * SECOND + MINUTE + POLL_MS]);
	});

	void it("keeps escalation across overlapping jobs but resets between batches even within one poll", (t) => {
		const first = ownJob({ timeLimitMs: 30 * SECOND });
		const root = rootSession(t);
		root.elapse(100 * SECOND);
		const second = ownJob();
		first.state = "exited";
		notify();
		root.elapse(200 * SECOND);
		const pinned = 90 * SECOND - POLL_MS;
		assert.deepEqual(root.alertedAt, [90 * SECOND, 3 * pinned + POLL_MS]);
		second.state = "exited";
		notify();
		ownJob();
		root.elapse(2 * MINUTE);
		assert.deepEqual(root.alertedAt, [90 * SECOND, 3 * pinned + POLL_MS, 6 * MINUTE + POLL_MS]);
		assert.equal(root.alerts()[2].details.alert, 3);
	});

	void it("resets when the next start arrives before the previous exit notification", (t) => {
		const first = ownJob();
		const root = rootSession(t);
		root.elapse(100 * SECOND);
		first.state = "exited";
		ownJob();
		notify();
		root.elapse(2 * MINUTE);
		assert.deepEqual(root.alertedAt, [MINUTE + POLL_MS, 100 * SECOND + MINUTE + POLL_MS]);
	});

	void it("restarts the count, not the step, on extension activity", (t) => {
		ownJob();
		const root = rootSession(t);
		root.elapse(100 * SECOND);
		root.recorder.emit({ type: "input", text: "still there?", source: "extension" }, root.ctx);
		root.elapse(5 * MINUTE);

		assert.deepEqual(root.alertedAt, [MINUTE + POLL_MS, 100 * SECOND + 3 * MINUTE + POLL_MS]);
	});

	void it("alerts no root during its run, none about a job whose end is under way, and no subagent about its own jobs", (t) => {
		ownJob({}, true);
		ownJob({ stopRequested: "stopped" });
		const ending = rootSession(t);
		ending.elapse(5 * MINUTE);
		assert.equal(ending.alerts().length, 0, "an exit message is due for each job");

		ownJob();
		ending.recorder.emit({ type: "agent_start" }, ending.ctx);
		ending.elapse(5 * MINUTE);
		assert.equal(ending.alerts().length, 0, "a session in its run is not parked");
		ending.recorder.emit({ type: "session_shutdown", reason: "quit" }, ending.ctx);

		t.mock.timers.reset();
		process.env.PI_SUBAGENT_SESSION = join(createTestDir(), "child.jsonl");
		const child = rootSession(t);
		child.elapse(5 * MINUTE);
		assert.equal(child.alerts().length, 0);
	});

	void it("waits for the earliest job deadline plus 60 s from the count's start, and keeps that limit for the follow-ups", (t) => {
		ownJob({ timeLimitMs: 5 * MINUTE });
		const root = rootSession(t);
		root.elapse(7 * MINUTE);
		root.recorder.emit({ type: "input", text: "hm", source: "extension" }, root.ctx);
		root.elapse(20 * MINUTE);

		// WARNING: the count starts at the first poll that sees the session parked, 2 s in, not at its last activity.
		assert.deepEqual(root.alertedAt, [6 * MINUTE, 7 * MINUTE + 3 * (6 * MINUTE - POLL_MS) + POLL_MS]);
		assert.match(
			root.alerts()[0].text,
			/the alert limit is 5m 58s; every job has its own time limit, the earliest ends 4m 58s after this parked count started\)/,
		);
	});

	void it("is recorded without a turn after Escape", (t) => {
		ownJob();
		const root = rootSession(t);
		root.recorder.emit({ type: "agent_start" }, root.ctx);
		root.recorder.emit({ type: "agent_settled", aborted: true }, root.ctx);
		root.elapse(2 * MINUTE);

		assert.deepEqual(
			root.alerts().map((alert) => alert.triggerTurn),
			[false],
		);
	});

	void it("continues a print run held for its jobs with the alert", async (t) => {
		ownJob();
		const root = rootSession(t, "60", "print");
		root.recorder.emit({ type: "agent_start" }, root.ctx);

		const event: AgentBeforeSettleEvent = {
			type: "agent_before_settle",
			entries: [],
			continue: false,
			context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
			outcome: "completed",
		};

		const settled = root.recorder.emitAndCollect(event, root.ctx);

		root.elapse(MINUTE + 2 * POLL_MS);
		const results = await settled;
		const entries = results.flatMap((result) => result?.entries ?? []);

		assert.deepEqual(
			entries.map((entry) => (entry.type === "custom_message" ? entry.customType : entry.type)),
			["subagent_attention"],
		);
		assert.equal(root.alerts().length, 0, "it went into the held run, not through a separate message");
	});

	void it("is not parked while the operator's own ! command runs, and restarts the count when it ends", (t) => {
		ownJob();
		const sessionManager = SessionManager.inMemory();
		const root = rootSession(t, "60", "tui", { sessionManager });
		root.elapse(30 * SECOND);
		root.recorder.emit({ type: "user_bash", command: "make release", excludeFromContext: false, cwd: "/" }, root.ctx);
		root.elapse(5 * MINUTE);
		assert.equal(root.alerts().length, 0, "no turn starts beside the operator's command");

		sessionManager.appendMessage({
			role: "bashExecution",
			command: "make release",
			output: "done",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			timestamp: Date.now(),
		});
		root.elapse(2 * MINUTE);

		assert.deepEqual(root.alertedAt, [30 * SECOND + 5 * MINUTE + MINUTE + POLL_MS]);
	});

	void it("waits for a ! command that never records a result only until the operator's next prompt", (t) => {
		ownJob();
		const root = rootSession(t, "60", "tui", { sessionManager: SessionManager.inMemory() });
		root.elapse(30 * SECOND);
		root.recorder.emit({ type: "user_bash", command: "missing-shell", excludeFromContext: false, cwd: "/" }, root.ctx);
		root.elapse(5 * MINUTE);
		assert.equal(root.alerts().length, 0, "no alert while the command may still run");

		root.recorder.emit({ type: "input", text: "anything new?", source: "interactive" }, root.ctx);
		root.elapse(2 * MINUTE);

		assert.deepEqual(root.alertedAt, [30 * SECOND + 5 * MINUTE + MINUTE + POLL_MS]);
	});

	void it("restarts the count on a keystroke in the editor, before any prompt is sent", (t) => {
		let typed: TerminalInputHandler | undefined;

		const ui = recordingUi({
			onTerminalInput: (handler) => {
				typed = handler;

				return () => {
					typed = undefined;
				};
			},
		});

		ownJob();
		const root = rootSession(t, "60", "tui", { ui });
		root.elapse(50 * SECOND);
		assert.equal(typed?.("h"), undefined, "the keystroke reaches the editor unchanged");
		root.elapse(50 * SECOND);
		typed?.("i");
		root.elapse(2 * MINUTE);

		assert.deepEqual(root.alertedAt, [100 * SECOND + MINUTE + POLL_MS]);
	});

	void it("measures a job deadline from the start of the current parked count, also after a compaction", (t) => {
		let compacting = false;
		ownJob({ timeLimitMs: 30 * MINUTE });
		const root = rootSession(t, "60", "tui", { isIdle: () => !compacting });
		root.elapse(10 * MINUTE);
		compacting = true;
		root.elapse(10 * MINUTE);
		compacting = false;
		root.elapse(15 * MINUTE);

		assert.deepEqual(root.alertedAt, [20 * MINUTE + 11 * MINUTE]);
		assert.match(
			root.alerts()[0].text,
			/the alert limit is 10m 58s; every job has its own time limit, the earliest ends 9m 58s after this parked count started\)/,
		);
	});

	void it("starts a fresh batch after /resume, starts a new session at 1x, and keeps the chain over /reload", (t) => {
		const first = ownJob();
		const sessionA = SessionManager.inMemory();
		const root = rootSession(t, "60", "tui", { sessionManager: sessionA });
		const resumed = extensionContext({ sessionManager: sessionA });

		const switchTo = (ctx: ExtensionContext, reason: "new" | "resume" | "reload") => {
			root.recorder.emit({ type: "session_shutdown", reason }, root.ctx);

			if (reason !== "reload") startObservationTask(undefined);
			root.recorder.emit({ type: "session_start", reason }, ctx);
		};

		root.elapse(2 * MINUTE);
		first.state = "exited";
		switchTo(extensionContext({ sessionManager: SessionManager.inMemory() }), "new");
		const other = ownJob();
		root.elapse(2 * MINUTE);
		other.state = "exited";
		switchTo(resumed, "resume");
		ownJob();
		root.elapse(4 * MINUTE);
		switchTo(resumed, "reload");
		root.elapse(7 * MINUTE);

		assert.deepEqual(
			root
				.alerts()
				.map((alert) => [
					alert.details.sessionId === sessionA.getSessionId() ? "A" : "B",
					alert.details.thresholdMs,
					alert.details.silenceMs >= 3 * MINUTE ? "3x+" : "1x",
				]),
			[
				["A", MINUTE, "1x"],
				["B", MINUTE, "1x"],
				["A", MINUTE, "1x"],
				["A", MINUTE, "3x+"],
				["A", MINUTE, "3x+"],
			],
		);
		assert.deepEqual(
			root.alertedAt,
			[MINUTE, 3 * MINUTE, 5 * MINUTE, 7 * MINUTE, 13 * MINUTE].map((ms) => ms + POLL_MS),
		);
	});

	void it("sends no alert at the settle of a run, whose time is not parked, and counts from the settle", async (t) => {
		ownJob();
		const root = rootSession(t);
		root.recorder.emit({ type: "agent_start" }, root.ctx);
		root.elapse(5 * MINUTE);

		const event: AgentBeforeSettleEvent = {
			type: "agent_before_settle",
			entries: [],
			continue: false,
			context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
			outcome: "completed",
		};

		const results = await root.recorder.emitAndCollect(event, root.ctx);

		assert.deepEqual(
			results.flatMap((result) => result?.entries ?? []),
			[],
			"the run's own time is not parked",
		);
		root.recorder.emit({ type: "agent_settled", aborted: false }, root.ctx);
		root.elapse(2 * MINUTE);

		assert.deepEqual(root.alertedAt, [5 * MINUTE + MINUTE + POLL_MS]);
	});

	for (const first of ["own", "child"] as const) {
		void it(`shares the task's 4 idle alerts with alerts about parked children, keeping the last for a new subject (${first} first)`, (t) => {
			const root = rootSession(t);
			const child = runningChild();

			if (first === "own") ownJob({ startedAt: Date.now() });
			else parkChild(child);
			root.elapse(30 * SECOND);

			if (first === "own") parkChild(child);
			else ownJob({ startedAt: Date.now() });
			root.elapse(20 * MINUTE);
			const later = runningChild();
			parkChild(later);
			root.elapse(5 * MINUTE);

			const second = first === "own" ? child.name : "own";
			const sent = idleAlertsOf(root.recorder);

			assert.deepEqual(
				sent.map(({ subject, alert }) => [subject, alert]),
				[
					[first === "own" ? "own" : child.name, 1],
					[second, 2],
					[first === "own" ? "own" : child.name, 3],
					[later.name, 4],
				],
				"each subject's first alert and one follow-up; the second follow-up is held back for a subject without one",
			);
			assert.match(
				sent[2].text,
				first === "own"
					? /No more alerts come about your parked jobs in this task: the last idle alert is kept/
					: /No more alerts come about this parked child in this task: the last idle alert is kept/,
			);
			assert.match(sent[3].text, /Idle alert 4 of at most 4 in this task/);
		});
	}
});
