import type { TestContext } from "node:test";
import type { AgentBeforeSettleEvent } from "@earendil-works/pi-coding-agent";
import { installAttentionAlerts } from "../attention-alerts.ts";
import type { OwnJobsAlertDetails } from "../own-job-alerts.ts";
import { loadProcessTools } from "../background-job-group.ts";
import { admitJob, type BackgroundJob, noteJobOutput, stopAllJobs } from "../background-jobs.ts";
import { installDurableTurn } from "../durable-turn.ts";
import { startObservationTask } from "../observation-ledger.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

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

function rootSession(t: TestContext, limitSeconds = "60", mode: "tui" | "print" = "tui") {
	t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
	process.env.PI_SUBAGENT_IDLE_ALERT = limitSeconds;
	startObservationTask(undefined);
	const recorder = new ExtensionRecorder();

	if (mode === "print") installDurableTurn(recorder.api);
	installAttentionAlerts(recorder.api, POLL_MS);
	const ctx = extensionContext({ mode });
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	const alertedAt: number[] = [];

	const elapse = (ms: number) => {
		for (let passed = 0; passed < ms; passed += POLL_MS) {
			t.mock.timers.tick(POLL_MS);

			while (alertedAt.length < ownAlertsOf(recorder).length) alertedAt.push(Date.now() - T0);
		}
	};

	return { recorder, ctx, elapse, alertedAt, alerts: () => ownAlertsOf(recorder) };
}

void describe("own-job alerts: a root session parked on its own background jobs alerts itself", () => {
	afterEach(async () => {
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

	void it("restarts the count, not the step, on the session's own activity", (t) => {
		ownJob();
		const root = rootSession(t);
		root.elapse(100 * SECOND);
		root.recorder.emit({ type: "input", text: "still there?", source: "interactive" }, root.ctx);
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
		root.recorder.emit({ type: "input", text: "hm", source: "interactive" }, root.ctx);
		root.elapse(20 * MINUTE);

		assert.deepEqual(root.alertedAt, [6 * MINUTE + POLL_MS, 7 * MINUTE + 18 * MINUTE + POLL_MS]);
		assert.match(
			root.alerts()[0].text,
			/the alert limit is 6m; every job has its own time limit, the earliest ends 5m after/,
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
});
