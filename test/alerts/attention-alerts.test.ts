import { chmodSync, mkdirSync, renameSync } from "node:fs";
import type { AgentBeforeSettleEvent, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { ATTENTION_ALERT_MESSAGE_TYPE } from "../../src/alerts/alert-message.ts";
import { installAttentionAlerts, type PassClock } from "../../src/alerts/attention-alerts.ts";
import { type ChildAlertDetails, takeDueAttentionAlerts } from "../../src/alerts/child-alerts.ts";
import { remainingAttentionAlerts, startObservationTask } from "../../src/observe/observation-ledger.ts";
import {
	type ChildCallStreak,
	type ChildStateSnapshot,
	writeChildStateSidecar,
} from "../../src/child-state/child-state-sidecar.ts";
import { readTaskBudgetSidecar } from "../../src/observe/task-budget-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join } from "../support/index.ts";
import { options } from "../support/idle-alert-polls.ts";
import { extensionContext, recordingUi } from "../support/extension-context.ts";
import { rendererTheme } from "../support/theme.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { childStateFixture } from "../support/observation-sessions.ts";
import { resetSubagentState, setRunningSubagent } from "../support/running-subagents.ts";
import { widgetOver } from "../support/panel-lines.ts";

const ALIVE = { isProcessAlive: () => true };

const FAILING: ChildCallStreak = { kind: "same-failure", name: "flaky_probe", args: '{"target":"db"}', count: 4 };

let childNumber = 0;

function runningChild(overrides: Partial<RunningSubagent> = {}) {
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

	setRunningSubagent(running);

	return running;
}

function writeState(child: RunningSubagent, overrides: Partial<ChildStateSnapshot>) {
	writeChildStateSidecar(
		child.sessionFile,
		childStateFixture({
			updatedAt: Date.now(),
			lastError: { source: "flaky_probe", message: "connection refused", at: Date.now() },
			...overrides,
		}),
	);
}

function alertsOf(recorder: ExtensionRecorder) {
	return recorder.sentMessages.filter((sent) => sent.message.customType === ATTENTION_ALERT_MESSAGE_TYPE);
}

type Sent = Pick<ExtensionRecorder["sentMessages"][number], "message">;

function isAlertDetails(value: unknown): value is Extract<ChildAlertDetails, { generation: string }> {
	return value instanceof Object && "generation" in value && "reason" in value;
}

function detailsOf(sent: Sent) {
	const details = sent.message.details;

	if (!isAlertDetails(details)) throw new Error(`not an alert: ${JSON.stringify(details)}`);

	return details;
}

function textOf(sent: Sent) {
	const content = sent.message.content;

	return Array.isArray(content) ? content.map((part) => ("text" in part ? part.text : "")).join("") : content;
}

function pass(taken: Sent[]) {
	for (const message of takeDueAttentionAlerts(ALIVE, options(Date.now()))) taken.push({ message });
}

function beforeSettle(
	outcome: AgentBeforeSettleEvent["outcome"],
	entries: SessionBoundaryDraft[] = [],
	continues = false,
) {
	const agentBeforeSettleEvent: AgentBeforeSettleEvent = {
		type: "agent_before_settle",
		entries,
		continue: continues,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome,
	};

	return agentBeforeSettleEvent;
}

function draftedAlerts(entries: readonly SessionBoundaryDraft[] | undefined) {
	return (entries ?? []).flatMap((entry) =>
		entry.type === "custom_message" && entry.customType === ATTENTION_ALERT_MESSAGE_TYPE
			? [
					{
						message: {
							customType: entry.customType,
							content: entry.content,
							display: entry.display,
							details: entry.details,
						},
					},
				]
			: [],
	);
}

const DEFAULT_POLL_MS = 2000;

function fakePassClock() {
	const pending = new Set<() => void>();

	return {
		arm(callback: () => void) {
			pending.add(callback);

			return () => {
				pending.delete(callback);
			};
		},
		armed: () => pending.size,
		fire() {
			const due = [...pending];
			pending.clear();

			for (const callback of due) callback();
		},
	} satisfies PassClock & { armed(): number; fire(): void };
}

const KEEP_ALIVE_MS = 1000;

function observedPasses() {
	const delays: number[] = [];
	const checks = new Set<() => void>();
	let passes = 0;

	const clock: PassClock = {
		arm(callback, ms) {
			delays.push(ms);

			const timer = setTimeout(() => {
				passes += 1;
				callback();

				for (const check of checks) check();
			}, ms);

			return () => clearTimeout(timer);
		},
	};

	return {
		clock,
		delays,
		passes: () => passes,
		until: (done: () => boolean) =>
			new Promise<void>((resolve) => {
				// WARNING: folder watches do not keep the process alive, so without this node:test cancels the waiting test.
				const alive = setInterval(() => {}, KEEP_ALIVE_MS);

				const check = () => {
					if (!done()) return;
					clearInterval(alive);
					checks.delete(check);
					resolve();
				};

				checks.add(check);
				check();
			}),
	};
}

void describe("needs-attention alerts to the direct parent", () => {
	afterEach(() => resetSubagentState());

	void it("alerts once when the same call failed 4 times in a row, listing the options", () => {
		startObservationTask(undefined);
		const taken: Sent[] = [];
		const child = runningChild();
		writeState(child, { callStreak: { ...FAILING, count: 3 } });
		pass(taken);
		assert.equal(taken.length, 0, "3 failures are a sign, not an alert");

		writeState(child, { callStreak: FAILING });
		pass(taken);
		writeState(child, { callStreak: { ...FAILING, count: 9 } });
		pass(taken);

		const alerts = taken;
		assert.equal(alerts.length, 1, "one alert per child, generation and reason");
		const [alert] = alerts;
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
		const taken: Sent[] = [];
		const child = runningChild();
		const streak: ChildCallStreak = { kind: "same-result", name: "read", args: '{"path":"a.ts"}', count: 4 };

		writeState(child, { callStreak: streak });
		pass(taken);
		assert.equal(taken.length, 0);

		writeState(child, { callStreak: { ...streak, count: 5 } });
		pass(taken);
		assert.equal(taken.length, 1);
		assert.match(textOf(taken[0]), /same result each time: read/);
	});

	void it("alerts again for a new generation or another reason of the same child", () => {
		startObservationTask(undefined);
		const taken: Sent[] = [];
		const child = runningChild();

		writeState(child, { callStreak: FAILING });
		pass(taken);
		writeState(child, { callStreak: { kind: "same-result", name: "read", args: "{}", count: 5 } });
		pass(taken);
		writeState(child, { callStreak: FAILING, generation: `${process.pid}.2` });
		pass(taken);
		writeState(child, { callStreak: FAILING, generation: `${process.pid}.2` });
		pass(taken);

		assert.deepEqual(
			taken.map((sent) => [detailsOf(sent).generation, detailsOf(sent).reason]),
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
		const taken: Sent[] = [];
		const children = Array.from({ length: 9 }, () => runningChild());

		for (const child of children) writeState(child, { callStreak: FAILING });
		pass(taken);
		pass(taken);

		const alerts = taken.slice();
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
		pass(taken);
		const next = taken.slice(8);
		assert.deepEqual(
			next.map((sent) => [detailsOf(sent).id, detailsOf(sent).alert]),
			[[children[8].id, 1]],
			"the alert the budget held goes out in the next task, and no other child is alerted twice",
		);
	});

	void it("never alerts on a run that is over, a stale state file, a verified run, or a child a wait owns", () => {
		startObservationTask(undefined);
		const taken: Sent[] = [];
		const exited = runningChild();
		writeState(exited, { callStreak: FAILING, state: "exited" });
		const idle = runningChild();
		writeState(idle, { callStreak: FAILING, state: "idle" });
		const verified = runningChild({ verifiedRunDir: "/tmp/runs/run-1", verifiedRunId: "run-1" });
		writeState(verified, { callStreak: FAILING });
		const awaited = runningChild({ allowSteerDelivery: false });
		writeState(awaited, { callStreak: FAILING });
		const before = { ...awaited };

		pass(taken);

		for (const message of takeDueAttentionAlerts({ isProcessAlive: () => false }, options(Date.now())))
			taken.push({ message });
		assert.equal(taken.length, 0);
		assert.deepEqual({ ...awaited }, before, "the alert pass leaves the child's result delivery untouched");

		awaited.allowSteerDelivery = true;
		pass(taken);
		assert.deepEqual(
			taken.map((sent) => detailsOf(sent).id),
			[awaited.id],
		);
	});

	void it("records an alert without a turn after the user stopped the run with Escape, until the next run", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext();
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			recorder.emit({ type: "agent_start" }, ctx);
			recorder.emit({ type: "agent_settled", aborted: true }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			t.mock.timers.tick(10);
			recorder.emit({ type: "agent_start" }, ctx);
			recorder.emit({ type: "agent_settled", aborted: false }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			t.mock.timers.tick(10);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			alertsOf(recorder).map((sent) => sent.options),
			[{ triggerTurn: false }, { triggerTurn: true }],
		);
	});

	void it("keeps the Escape stop across /reload: the next extension instance wakes no one until the next run", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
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
			t.mock.timers.tick(10);
			after.emit({ type: "agent_start" }, ctx);
			after.emit({ type: "agent_settled", aborted: false }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			t.mock.timers.tick(10);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.equal(alertsOf(before).length, 0);
		assert.deepEqual(
			alertsOf(after).map((sent) => sent.options),
			[{ triggerTurn: false }, { triggerTurn: true }],
			"recorded without a turn after the reload, and waking again from the next run on",
		);
	});

	void it("wakes an idle parent with one alert at a time; the run it starts gets the others before it settles", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext({ isIdle: () => alertsOf(recorder).length === 0 });
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		const first = runningChild();
		const second = runningChild();
		const earlier: SessionBoundaryDraft = { type: "custom", customType: "other-extension", data: {} };

		try {
			writeState(first, { callStreak: FAILING });
			writeState(second, { callStreak: FAILING });
			t.mock.timers.tick(10);
			t.mock.timers.tick(10);
			assert.deepEqual(
				alertsOf(recorder).map((sent) => [detailsOf(sent).id, sent.options]),
				[[first.id, { triggerTurn: true }]],
				"one wake; the second alert is not sent while the run it started is busy",
			);

			recorder.emit({ type: "agent_start" }, ctx);
			const [result] = await recorder.emitAndCollect(beforeSettle("completed", [earlier]), ctx);
			assert.equal(result?.continue, true, "the run continues once to read the alert");
			assert.deepEqual(result?.entries?.[0], earlier, "drafts of earlier handlers stay first");
			assert.deepEqual(
				draftedAlerts(result?.entries).map((sent) => [detailsOf(sent).id, detailsOf(sent).alert]),
				[[second.id, 2]],
			);
			assert.equal(alertsOf(recorder).length, 1, "the injected alert is not sent to Pi's queue");
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("holds an alert from the start of a run until this extension sees it settle, even when Pi reports idle earlier", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext({ isIdle: () => true });
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			recorder.emit({ type: "agent_start" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			t.mock.timers.tick(10);
			t.mock.timers.tick(10);
			assert.equal(alertsOf(recorder).length, 0, "nothing is sent while the run has not settled");
			assert.equal(remainingAttentionAlerts(), 8, "nothing is charged while held");

			await recorder.emitAndCollect({ type: "agent_settled", aborted: true }, ctx);
			t.mock.timers.tick(10);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			alertsOf(recorder).map((sent) => sent.options),
			[{ triggerTurn: false }],
			"the stopped run records the alert at its settle, once and without a turn",
		);
		assert.equal(remainingAttentionAlerts(), 7);
	});

	void it("records alerts without continuing a run that ended in an error", async () => {
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext();
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			recorder.emit({ type: "agent_start" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });
			const [result] = await recorder.emitAndCollect(beforeSettle("error"), ctx);
			assert.equal(draftedAlerts(result?.entries).length, 1, "recorded with the run");
			assert.equal(result?.continue, false, "an error ends the run; the alert does not retry it");
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("records an injected alert at the settle when the boundary dropped it, never one the session recorded", async () => {
		startObservationTask(undefined);
		const sessionManager = SessionManager.inMemory();
		const ctx = extensionContext({ sessionManager });
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			recorder.emit({ type: "agent_start" }, ctx);
			const kept = runningChild();
			writeState(kept, { callStreak: FAILING });
			const dropped = runningChild();
			writeState(dropped, { callStreak: FAILING });
			const [result] = await recorder.emitAndCollect(beforeSettle("completed"), ctx);
			const injected = draftedAlerts(result?.entries);
			const keptAlert = injected.find((alert) => detailsOf(alert).id === kept.id);
			const droppedAlert = injected.find((alert) => detailsOf(alert).id === dropped.id);
			assert.ok(keptAlert && droppedAlert, "both children were alerted on");
			sessionManager.appendCustomMessageEntry(
				ATTENTION_ALERT_MESSAGE_TYPE,
				textOf(keptAlert),
				true,
				detailsOf(keptAlert),
			);
			await recorder.emitAndCollect({ type: "agent_settled", aborted: false }, ctx);

			assert.deepEqual(
				alertsOf(recorder).map((alert) => [alert.message.details, textOf(alert), alert.options]),
				[[detailsOf(droppedAlert), textOf(droppedAlert), { triggerTurn: false }]],
				"the dropped alert, unchanged, once, without a turn",
			);
			assert.equal(remainingAttentionAlerts(), 6, "each alert is charged once");
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("leaves an alert held at shutdown uncharged and unsent; the next session gets it as a wake", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		startObservationTask(undefined);
		const before = new ExtensionRecorder();
		installAttentionAlerts(before.api, 10);
		before.emit({ type: "session_start", reason: "startup" }, extensionContext());
		before.emit({ type: "agent_start" }, extensionContext());
		writeState(runningChild(), { callStreak: FAILING });
		t.mock.timers.tick(10);
		before.emit({ type: "session_shutdown", reason: "new" }, extensionContext());
		assert.equal(alertsOf(before).length, 0, "nothing goes to the closing session");
		assert.equal(remainingAttentionAlerts(), 8, "nothing is charged");

		const after = new ExtensionRecorder();
		installAttentionAlerts(after.api, 10);
		after.emit({ type: "session_start", reason: "new" }, extensionContext());

		try {
			t.mock.timers.tick(10);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, extensionContext());
		}

		assert.deepEqual(
			alertsOf(after).map((sent) => sent.options),
			[{ triggerTurn: true }],
		);
	});

	void it("ends the Escape stop at a session boundary: a new session's alerts wake it", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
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
			t.mock.timers.tick(10);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, extensionContext());
		}

		assert.deepEqual(
			alertsOf(after).map((sent) => sent.options),
			[{ triggerTurn: true }],
		);
	});

	void it("arms no timer while no child state changes (no wakeup while nothing changes), and cancels its timers at shutdown", () => {
		startObservationTask(undefined);
		const clock = fakePassClock();
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10, clock);
		const ctx = extensionContext();
		const child = runningChild();
		writeState(child, { callStreak: { ...FAILING, count: 1 } });

		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		assert.equal(clock.armed(), 1, "the session start arms one pass");
		clock.fire();
		assert.equal(clock.armed(), 0, "nothing is armed while nothing changes");

		writeState(child, { runningTools: [{ id: "call-1", name: "bash", args: "{}", startedAt: Date.now() }] });
		runningChild();
		clock.fire();
		assert.equal(clock.armed(), 1, "a silent foreground call keeps the silence clock ticking");
		writeState(child, { runningTools: [] });
		clock.fire();
		assert.equal(clock.armed(), 0, "the tick stops once no call is silent");

		runningChild();
		assert.equal(clock.armed(), 1, "a roster change arms a pass");
		recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		assert.equal(clock.armed(), 0, "the shutdown cancels it");
		writeState(child, { callStreak: FAILING });
		assert.equal(alertsOf(recorder).length, 0, "no pass after shutdown");
	});

	void it("polls for a sign of life while a child with an idle-timeout runs, wakes an idle parent once the sign is missing, and stops polling when no such child runs", () => {
		startObservationTask(undefined);
		const clock = fakePassClock();
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10, clock);
		const ctx = extensionContext();
		const child = runningChild({ timeoutBudget: { idleTimeoutSeconds: 180 }, idleAlertSeconds: 0 });
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			for (let poll = 0; poll < 3; poll++) {
				clock.fire();
				assert.equal(clock.armed(), 1, "a missing sign changes no file, so only a poll finds it");
			}

			assert.equal(alertsOf(recorder).length, 0);

			child.signOfLifeMissingSince = Date.now() - 216_000;
			clock.fire();
			assert.deepEqual(
				alertsOf(recorder).map((sent) => sent.options),
				[{ triggerTurn: true }],
			);
			assert.match(textOf(alertsOf(recorder)[0]), /no sign of life for 3m 36s/);

			resetSubagentState();
			runningChild({ timeoutBudget: { timeoutSeconds: 600 } });
			clock.fire();
			assert.equal(clock.armed(), 0, "a child without an idle-timeout needs no poll");
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("alerts on a state file change through a watch on the child's session folder, with no poll", async () => {
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		const observed = observedPasses();
		installAttentionAlerts(recorder.api, DEFAULT_POLL_MS, observed.clock);
		const ctx = extensionContext();
		const child = runningChild();
		writeState(child, { callStreak: { ...FAILING, count: 1 } });
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			await observed.until(() => observed.passes() === 1);
			assert.equal(alertsOf(recorder).length, 0);
			writeState(child, { callStreak: FAILING });
			await observed.until(() => alertsOf(recorder).length === 1);
			assert.ok(
				observed.delays.every((ms) => ms < DEFAULT_POLL_MS),
				`only change passes were armed, never a poll: ${observed.delays.join(", ")}`,
			);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("alerts on a state file in a session folder that was renamed away and made again", async () => {
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		const observed = observedPasses();
		installAttentionAlerts(recorder.api, DEFAULT_POLL_MS, observed.clock);
		const ctx = extensionContext();
		const dir = join(createTestDir(), "session");
		mkdirSync(dir);
		const child = runningChild({ sessionFile: join(dir, "child.jsonl") });
		writeState(child, { callStreak: { ...FAILING, count: 1 } });
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			await observed.until(() => observed.passes() === 1);
			renameSync(dir, `${dir}-old`);
			mkdirSync(dir);
			writeState(child, { callStreak: FAILING });
			await observed.until(() => alertsOf(recorder).length === 1);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("alerts on a state file in a session folder whose parent folder was renamed away and made again, by the widget's next label redraw", async () => {
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		const observed = observedPasses();
		installAttentionAlerts(recorder.api, DEFAULT_POLL_MS, observed.clock);
		const ctx = extensionContext();
		const root = join(createTestDir(), "run");
		const dir = join(root, "session");
		mkdirSync(dir, { recursive: true });
		const child = runningChild({ sessionFile: join(dir, "child.jsonl"), startTime: Date.now() });
		writeState(child, { callStreak: { ...FAILING, count: 1 } });
		const widget = widgetOver(() => [child]);
		widget.attachContext(extensionContext({ ui: recordingUi({ theme: rendererTheme() }) }));
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			await observed.until(() => observed.passes() === 1);
			renameSync(root, `${root}-old`);
			mkdirSync(dir, { recursive: true });
			writeState(child, { callStreak: FAILING });
			await observed.until(() => alertsOf(recorder).length === 1);
		} finally {
			widget.detachContext();
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}
	});

	void it("stops and says so when the task budget file cannot be written, instead of crashing", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const dir = createTestDir();
		startObservationTask(join(dir, "parent.jsonl"));
		chmodSync(dir, 0o500);
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, 10);
		const ctx = extensionContext();

		try {
			recorder.emit({ type: "session_start", reason: "startup" }, ctx);
			writeState(runningChild(), { callStreak: FAILING });

			for (let poll = 0; poll < 6; poll += 1) t.mock.timers.tick(10);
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
