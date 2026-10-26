import { chmodSync } from "node:fs";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	ATTENTION_ALERT_MESSAGE_TYPE,
	type AttentionAlertDetails,
	installAttentionAlerts,
	sendDueAttentionAlerts,
} from "../../src/runtime/attention-alerts.ts";
import { remainingAttentionAlerts, startObservationTask } from "../../src/runtime/observation-ledger.ts";
import {
	type ChildCallStreak,
	type ChildStateSnapshot,
	writeChildStateSidecar,
} from "../../src/session/child-state-sidecar.ts";
import { readTaskBudgetSidecar } from "../../src/session/task-budget-sidecar.ts";
import { registerSubagentStatusTool } from "../../src/tools/subagent-status-tool.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	ExtensionRecorder,
	extensionContext,
	it,
	join,
	resetSubagentStateForTest,
	setRunningSubagentForTest,
	sleep,
} from "../support/index.ts";
import { childStateFixture } from "../support/observation-sessions.ts";

const ALIVE = { isProcessAlive: () => true };

const FAILING: ChildCallStreak = { kind: "same-failure", name: "flaky_probe", args: '{"target":"db"}', count: 4 };

let childNumber = 0;

function runningChild(overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	childNumber += 1;

	const running: RunningSubagent = {
		id: `c${childNumber}`,
		name: `prober-${childNumber}`,
		task: "Probe the database",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now() - 60_000,
		sessionFile: join(createTestDir(), `child-${childNumber}.jsonl`),
		...overrides,
	};

	setRunningSubagentForTest(running);

	return running;
}

function writeState(child: RunningSubagent, overrides: Partial<ChildStateSnapshot>): void {
	writeChildStateSidecar(
		child.sessionFile,
		childStateFixture({
			updatedAt: Date.now(),
			lastError: { source: "flaky_probe", message: "connection refused", at: Date.now() },
			...overrides,
		}),
	);
}

function sink() {
	const recorder = new ExtensionRecorder();

	return { recorder, sink: recorder.api };
}

function alertsOf(recorder: ExtensionRecorder) {
	return recorder.sentMessages.filter((sent) => sent.message.customType === ATTENTION_ALERT_MESSAGE_TYPE);
}

type Sent = ExtensionRecorder["sentMessages"][number];

function isAlertDetails(value: unknown): value is AttentionAlertDetails {
	return value instanceof Object && "generation" in value && "reason" in value;
}

function detailsOf(sent: Sent): AttentionAlertDetails {
	const details = sent.message.details;

	if (!isAlertDetails(details)) throw new Error(`not an alert: ${JSON.stringify(details)}`);

	return details;
}

function textOf(sent: Sent): string {
	const content = sent.message.content;

	return Array.isArray(content) ? content.map((part) => ("text" in part ? part.text : "")).join("") : content;
}

function pass(target: { sink: ExtensionRecorder["api"] }, wake = true): void {
	sendDueAttentionAlerts(target.sink, { wake, probe: ALIVE });
}

void describe("needs-attention alerts to the direct parent", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("alerts once when the same call failed 4 times in a row, listing the options, and wakes the parent", () => {
		startObservationTask(undefined);
		const parent = sink();
		const child = runningChild();
		writeState(child, { callStreak: { ...FAILING, count: 3 } });
		pass(parent);
		assert.equal(alertsOf(parent.recorder).length, 0, "3 failures are a sign, not an alert");

		writeState(child, { callStreak: FAILING });
		pass(parent);
		writeState(child, { callStreak: { ...FAILING, count: 9 } });
		pass(parent);

		const alerts = alertsOf(parent.recorder);
		assert.equal(alerts.length, 1, "one alert per child, generation and reason");
		const [alert] = alerts;
		assert.deepEqual(alert.options, { triggerTurn: true, deliverAs: "steer" });
		assert.equal(alert.message.display, true);
		const { alertId } = detailsOf(alert);
		assert.match(
			alertId,
			/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
			"each alert has its own id",
		);
		assert.deepEqual(detailsOf(alert), {
			alertId,
			id: child.id,
			name: child.name,
			agent: "worker",
			sessionFile: child.sessionFile,
			generation: `${process.pid}.1`,
			reason: "same-failure",
			tool: "flaky_probe",
			args: '{"target":"db"}',
			count: 4,
			alert: 1,
			alertsPerTask: 8,
		});

		const text = textOf(alert);
		assert.match(text, new RegExp(`^Subagent ${child.name} \\[${child.id}\\] \\(worker\\) needs attention: `));
		assert.match(text, /same call 4 times in a row and each one failed: flaky_probe \{"target":"db"\}/);
		assert.match(text, /Last error: "connection refused"/);
		assert.match(text, /nothing was stopped/);

		for (const option of ["subagent_message", "subagent_kill", "subagent_resume", "tell your own parent or the user"]) {
			assert.ok(text.includes(option), `the alert lists ${option}`);
		}
	});

	void it("alerts when the same call and result repeat 5 times in a row, not 4", () => {
		startObservationTask(undefined);
		const parent = sink();
		const child = runningChild();
		const streak: ChildCallStreak = { kind: "same-result", name: "read", args: '{"path":"a.ts"}', count: 4 };

		writeState(child, { callStreak: streak });
		pass(parent);
		assert.equal(alertsOf(parent.recorder).length, 0);

		writeState(child, { callStreak: { ...streak, count: 5 } });
		pass(parent);
		assert.equal(alertsOf(parent.recorder).length, 1);
		assert.match(textOf(alertsOf(parent.recorder)[0]), /same result each time: read/);
	});

	void it("alerts again for a new generation or another reason of the same child", () => {
		startObservationTask(undefined);
		const parent = sink();
		const child = runningChild();

		writeState(child, { callStreak: FAILING });
		pass(parent);
		writeState(child, { callStreak: { kind: "same-result", name: "read", args: "{}", count: 5 } });
		pass(parent);
		writeState(child, { callStreak: FAILING, generation: `${process.pid}.2` });
		pass(parent);
		writeState(child, { callStreak: FAILING, generation: `${process.pid}.2` });
		pass(parent);

		assert.deepEqual(
			alertsOf(parent.recorder).map((sent) => [detailsOf(sent).generation, detailsOf(sent).reason]),
			[
				[`${process.pid}.1`, "same-failure"],
				[`${process.pid}.1`, "same-result"],
				[`${process.pid}.2`, "same-failure"],
			],
		);
	});

	void it("sends at most 8 alerts per task, says which is the last, and sends a held one in the next task", () => {
		const observerSession = join(createTestDir(), "parent.jsonl");
		startObservationTask(observerSession);
		const parent = sink();
		const children = Array.from({ length: 9 }, () => runningChild());

		for (const child of children) writeState(child, { callStreak: FAILING });
		pass(parent);
		pass(parent);

		const alerts = alertsOf(parent.recorder);
		assert.equal(alerts.length, 8);
		assert.deepEqual(
			alerts.map((sent) => detailsOf(sent).alert),
			[1, 2, 3, 4, 5, 6, 7, 8],
		);
		assert.match(textOf(alerts[6]), /Needs-attention alert 7 of at most 8 in this task\.$/);
		assert.match(textOf(alerts[7]), /This is the last needs-attention alert of this task \(8 per task\)\.$/);
		const budget = readTaskBudgetSidecar(observerSession);
		assert.equal(
			budget.kind === "ok" ? budget.budget.attentionAlerts : budget.kind,
			8,
			"the count is kept with the task",
		);

		startObservationTask(observerSession);
		pass(parent);
		const next = alertsOf(parent.recorder).slice(8);
		assert.deepEqual(
			next.map((sent) => [detailsOf(sent).id, detailsOf(sent).alert]),
			[[children[8].id, 1]],
			"the alert the budget held goes out in the next task, and no other child is alerted twice",
		);
	});

	void it("never alerts on a run that is over, a stale state file, a verified run, or a child a wait owns", () => {
		startObservationTask(undefined);
		const parent = sink();
		const exited = runningChild();
		writeState(exited, { callStreak: FAILING, state: "exited" });
		const idle = runningChild();
		writeState(idle, { callStreak: FAILING, state: "idle" });
		const verified = runningChild({ verifiedRunId: "run-1" });
		writeState(verified, { callStreak: FAILING });
		const awaited = runningChild({ allowSteerDelivery: false });
		writeState(awaited, { callStreak: FAILING });
		const before = { ...awaited };

		pass(parent);
		sendDueAttentionAlerts(parent.sink, { wake: true, probe: { isProcessAlive: () => false } });
		assert.equal(alertsOf(parent.recorder).length, 0);
		assert.deepEqual({ ...awaited }, before, "the alert pass leaves the child's result delivery untouched");

		// The wait ended (a wait with a timeout returns while the child runs): the alert goes out now.
		awaited.allowSteerDelivery = true;
		pass(parent);
		assert.deepEqual(
			alertsOf(parent.recorder).map((sent) => detailsOf(sent).id),
			[awaited.id],
		);
	});

	void it("records an alert without a turn after the user stopped the run with Escape, until the next run", async () => {
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext();
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			recorder.emit({ type: "agent_start" }, ctx);
			recorder.emit({ type: "agent_settled", aborted: true }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(60);
			recorder.emit({ type: "agent_start" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(60);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			alertsOf(recorder).map((sent) => sent.options),
			[{ triggerTurn: false }, { triggerTurn: true, deliverAs: "steer" }],
		);
	});

	void it("keeps the Escape stop across /reload: the next extension instance wakes no one until the next run", async () => {
		startObservationTask(undefined);
		const ctx = extensionContext();
		const before = new ExtensionRecorder();
		installAttentionAlerts(before.api, 10);
		before.emit({ type: "session_start", reason: "startup" }, ctx);
		before.emit({ type: "agent_start" }, ctx);
		before.emit({ type: "agent_settled", aborted: true }, ctx);
		before.emit({ type: "session_shutdown", reason: "reload" }, ctx);

		const after = new ExtensionRecorder();
		installAttentionAlerts(after.api, 10);
		after.emit({ type: "session_start", reason: "reload" }, ctx);

		try {
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(60);
			after.emit({ type: "agent_start" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(60);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.equal(alertsOf(before).length, 0);
		assert.deepEqual(
			alertsOf(after).map((sent) => sent.options),
			[{ triggerTurn: false }, { triggerTurn: true, deliverAs: "steer" }],
			"recorded without a turn after the reload, and waking again from the next run on",
		);
	});

	void it("records again, after a /reload, an alert a settled run lost, never one the session recorded", async () => {
		startObservationTask(undefined);
		const sessionManager = SessionManager.inMemory();
		const ctx = extensionContext({ sessionManager });
		const before = new ExtensionRecorder();
		installAttentionAlerts(before.api, 10);
		before.emit({ type: "session_start", reason: "startup" }, ctx);
		before.emit({ type: "agent_start" }, ctx);
		const lost = runningChild();
		writeState(lost, { callStreak: FAILING });
		const consumed = runningChild();
		writeState(consumed, { callStreak: FAILING });
		await sleep(60);
		const sent = alertsOf(before);
		const lostAlert = sent.find((alert) => detailsOf(alert).id === lost.id);
		const consumedAlert = sent.find((alert) => detailsOf(alert).id === consumed.id);
		assert.ok(lostAlert && consumedAlert, "both children were alerted on");
		// The model read one steer, so the session records it; Escape cleared the other.
		sessionManager.appendCustomMessageEntry(
			ATTENTION_ALERT_MESSAGE_TYPE,
			textOf(consumedAlert),
			true,
			detailsOf(consumedAlert),
		);
		before.emit({ type: "session_shutdown", reason: "reload" }, ctx);

		const after = new ExtensionRecorder();
		installAttentionAlerts(after.api, 10);
		after.emit({ type: "session_start", reason: "reload" }, ctx);

		try {
			await sleep(60);
			assert.equal(alertsOf(after).length, 0, "a steer may still be queued until the run settles");
			after.emit({ type: "agent_settled", aborted: true }, ctx);
			await sleep(60);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			alertsOf(after).map((alert) => [alert.message.details, textOf(alert), alert.options]),
			[[detailsOf(lostAlert), textOf(lostAlert), { triggerTurn: false }]],
			"the lost alert, unchanged, once, without a turn",
		);
		assert.equal(remainingAttentionAlerts(), 6, "each alert is charged once");
	});

	void it("records an alert Escape cleared again on the second pass after the settle, once and without a turn", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		startObservationTask(undefined);
		const ctx = extensionContext({ mode: "tui" });
		const parent = new ExtensionRecorder();
		installAttentionAlerts(parent.api, 10);
		parent.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			parent.emit({ type: "agent_start" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			t.mock.timers.tick(10);
			parent.emit({ type: "agent_settled", aborted: true }, ctx);
			t.mock.timers.tick(10);
			assert.equal(alertsOf(parent).length, 1, "the first pass may run before a manual compaction announces itself");
			t.mock.timers.tick(10);
			t.mock.timers.tick(10);
		} finally {
			parent.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			alertsOf(parent).map((sent) => [detailsOf(sent).alertId, sent.options]),
			[
				[detailsOf(alertsOf(parent)[0]).alertId, { triggerTurn: true, deliverAs: "steer" }],
				[detailsOf(alertsOf(parent)[0]).alertId, { triggerTurn: false }],
			],
		);
	});

	void it("leaves the queued alert alone when a manual compaction aborted the run without clearing the queue", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		startObservationTask(undefined);
		const ctx = extensionContext({ mode: "tui" });
		const parent = new ExtensionRecorder();
		installAttentionAlerts(parent.api, 10);
		parent.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			parent.emit({ type: "agent_start" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			t.mock.timers.tick(10);
			parent.emit({ type: "agent_settled", aborted: true }, ctx);
			// A pass while other extensions' settle handlers still run, then the compaction starts.
			t.mock.timers.tick(10);
			parent.emit(
				{ type: "session_compact_failed", reason: "manual", aborted: false, willRetry: false, fromExtension: false },
				ctx,
			);

			for (let tick = 0; tick < 3; tick++) t.mock.timers.tick(10);
		} finally {
			parent.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.equal(alertsOf(parent).length, 1, "the next run consumes the queued steer; nothing is sent again");
	});

	void it("ends the Escape stop at a session boundary: a new session's alerts wake it", async () => {
		startObservationTask(undefined);
		const before = new ExtensionRecorder();
		installAttentionAlerts(before.api, 10);
		before.emit({ type: "session_start", reason: "startup" }, extensionContext());
		before.emit({ type: "agent_settled", aborted: true }, extensionContext());
		before.emit({ type: "session_shutdown", reason: "new" }, extensionContext());

		const after = new ExtensionRecorder();
		installAttentionAlerts(after.api, 10);
		after.emit({ type: "session_start", reason: "new" }, extensionContext());

		try {
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(60);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, extensionContext());
		}

		assert.deepEqual(
			alertsOf(after).map((sent) => sent.options),
			[{ triggerTurn: true, deliverAs: "steer" }],
		);
	});

	void it("comes with observation in the parent: on with subagent_status, off with PI_SUBAGENT_DISABLE_OBSERVATION", async () => {
		const parents = [{}, { PI_SUBAGENT_DISABLE_OBSERVATION: "1" }].map((env) => {
			const recorder = new ExtensionRecorder();
			registerSubagentStatusTool(recorder.api, () => true, env);
			recorder.emit({ type: "session_start", reason: "startup" }, extensionContext());

			return recorder;
		});

		try {
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(2500);
		} finally {
			for (const recorder of parents) recorder.emit({ type: "session_shutdown", reason: "quit" }, extensionContext());
		}

		assert.deepEqual(
			parents.map((recorder) => alertsOf(recorder).length),
			[1, 0],
		);
	});

	void it("polls with an unref'd timer that stops at shutdown", async () => {
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext();
		const timersBefore = process.getActiveResourcesInfo().filter((name) => name === "Timeout").length;

		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		assert.equal(
			process.getActiveResourcesInfo().filter((name) => name === "Timeout").length,
			timersBefore,
			"the poll keeps no process alive",
		);
		recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		writeState(runningChild(), { callStreak: FAILING });
		await sleep(60);

		assert.equal(alertsOf(recorder).length, 0, "no pass after shutdown");
	});

	void it("stops and says so when the task budget file cannot be written, instead of crashing", async () => {
		const dir = createTestDir();
		startObservationTask(join(dir, "parent.jsonl"));
		chmodSync(dir, 0o500);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext();

		try {
			recorder.emit({ type: "session_start", reason: "startup" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			await sleep(60);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
			chmodSync(dir, 0o700);
		}

		const sent = alertsOf(recorder);
		assert.equal(sent.length, 1, "one notice, then the poll stopped");
		assert.match(textOf(sent[0]), /^Needs-attention alerts stopped for this session: .*EACCES/);
		assert.deepEqual(sent[0].options, { triggerTurn: false });
	});
});
