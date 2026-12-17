import type { TestContext } from "node:test";
import type {
	ToolExecutionEndEvent,
	ToolExecutionStartEvent,
	ToolExecutionUpdateEvent,
} from "@earendil-works/pi-coding-agent";
import {
	ATTENTION_ALERT_MESSAGE_TYPE,
	type AttentionAlertDetails,
	type IdleAlertOptions,
	installAttentionAlerts,
	takeDueAttentionAlerts,
	tickIdleClocks,
} from "../../src/runtime/attention-alerts.ts";
import { type IdleAlertSetting, parseIdleAlertSetting } from "../../src/runtime/idle-alerts.ts";
import { startObservationTask } from "../../src/runtime/observation-ledger.ts";
import { installChildStateRecorder } from "../../src/session/child-state-recorder.ts";
import {
	type ChildRunningTool,
	type ChildStateSnapshot,
	writeChildStateSidecar,
} from "../../src/session/child-state-sidecar.ts";
import type { JsonObject } from "../../src/session/session-json.ts";
import { readTaskBudgetSidecar } from "../../src/session/task-budget-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, join, writeFileSync } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { resetSubagentStateForTest, setRunningSubagentForTest } from "../support/project.ts";
import { childStateFixture } from "../support/observation-sessions.ts";

const ALIVE = { isProcessAlive: () => true };

const T0 = 1_800_000_000_000;

const SECOND = 1000;

const MINUTE = 60 * SECOND;

const POLL_MS = 2000;

const TEN_MINUTES: IdleAlertSetting = { kind: "seconds", seconds: 600 };

type Sent = Pick<ExtensionRecorder["sentMessages"][number], "message"> & { options?: unknown };

let childNumber = 0;

function runningChild(overrides: Partial<RunningSubagent> = {}) {
	childNumber += 1;

	const running: RunningSubagent = {
		id: `i${childNumber}`,
		name: `builder-${childNumber}`,
		task: "Build the project",
		agent: "worker",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: T0 - MINUTE,
		sessionFile: join(createTestDir(), `child-${childNumber}.jsonl`),
		...overrides,
	};

	setRunningSubagentForTest(running);

	return running;
}

function bashCall(overrides: Partial<ChildRunningTool> = {}) {
	return {
		id: "call-1",
		name: "bash",
		args: '{"command":"./scripts/watch-osd.sh --follow"}',
		startedAt: T0,
		...overrides,
	} satisfies ChildRunningTool;
}

function writeState(child: RunningSubagent, overrides: Partial<ChildStateSnapshot> = {}) {
	writeChildStateSidecar(child.sessionFile, childStateFixture({ updatedAt: T0, lastActivityAt: T0, ...overrides }));
}

function isAlertDetails(value: unknown): value is AttentionAlertDetails {
	return value instanceof Object && "reason" in value && "generation" in value;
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

function idleOnly(sent: Sent[]) {
	return sent.filter((each) => isAlertDetails(each.message.details) && each.message.details.reason === "idle");
}

function options(now: number, overrides: Partial<IdleAlertOptions> = {}) {
	return { setting: TEN_MINUTES, canMessage: true, now, ...overrides } satisfies IdleAlertOptions;
}

function pollsFrom(fromMs: number, toMs: number, overrides: Partial<IdleAlertOptions> = {}, stepMs = POLL_MS) {
	const taken: Sent[] = [];

	for (let now = fromMs; now <= toMs; now += stepMs) {
		tickIdleClocks(ALIVE, now);

		for (const message of takeDueAttentionAlerts(ALIVE, Number.POSITIVE_INFINITY, options(now, overrides))) {
			taken.push({ message });
		}
	}

	return taken;
}

function start(id: string, name: string, args: JsonObject, parent?: string) {
	const event: ToolExecutionStartEvent = { type: "tool_execution_start", toolCallId: id, toolName: name, args };

	if (parent) event.parentToolCallId = parent;

	return event;
}

function end(id: string, name: string, parent?: string) {
	const event: ToolExecutionEndEvent = {
		type: "tool_execution_end",
		toolCallId: id,
		toolName: name,
		result: { content: [{ type: "text", text: "ok" }], details: {} },
		isError: false,
		durationMs: 1,
	};

	if (parent) event.parentToolCallId = parent;

	return event;
}

function output(id: string, name: string, text: string, parent?: string) {
	const event: ToolExecutionUpdateEvent = {
		type: "tool_execution_update",
		toolCallId: id,
		toolName: name,
		args: {},
		partialResult: { content: [{ type: "text", text }] },
	};

	if (parent) event.parentToolCallId = parent;

	return event;
}

function codemodePublish(id: string) {
	return {
		type: "tool_execution_update",
		toolCallId: id,
		toolName: "codemode",
		args: {},
		partialResult: { content: [], details: { calls: [] } },
	} satisfies ToolExecutionUpdateEvent;
}

type ToolEvent = ToolExecutionStartEvent | ToolExecutionEndEvent | ToolExecutionUpdateEvent;

function recordedChild(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: T0 });
	const child = runningChild();
	writeFileSync(child.sessionFile, "");
	const recorder = new ExtensionRecorder();
	installChildStateRecorder(recorder.api, { PI_SUBAGENT_SESSION: child.sessionFile });
	const ctx = extensionContext();
	recorder.emit({ type: "session_start", reason: "startup" }, ctx);
	recorder.emit({ type: "agent_start" }, ctx);
	const taken: Sent[] = [];
	let sincePoll = 0;

	const elapse = (ms: number) => {
		for (let passed = 0; passed < ms; passed += 100) {
			t.mock.timers.tick(100);
			sincePoll += 100;

			if (sincePoll < POLL_MS) continue;
			sincePoll = 0;
			const now = Date.now();
			tickIdleClocks(ALIVE, now);

			for (const message of takeDueAttentionAlerts(ALIVE, Number.POSITIVE_INFINITY, options(now))) {
				taken.push({ message });
			}
		}
	};

	const emit = (event: ToolEvent) => {
		if (event.type === "tool_execution_start") recorder.emit(event, ctx);
		else if (event.type === "tool_execution_end") recorder.emit(event, ctx);
		else recorder.emit(event, ctx);
	};

	return { emit, elapse, taken };
}

void describe("idle alerts: a child silent in a foreground call wakes its parent", () => {
	afterEach(() => resetSubagentStateForTest());

	void it("alerts on a bash call silent for 10, 30 and 90 minutes, never before, and never again for that call", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall()] });

		assert.equal(pollsFrom(T0, T0 + 10 * MINUTE - POLL_MS).length, 0, "nothing before 10 minutes of silence");
		const alertedAt: number[] = [];
		const taken: Sent[] = [];

		for (let now = T0 + 10 * MINUTE; now <= T0 + 5 * 60 * MINUTE; now += POLL_MS) {
			for (const sent of pollsFrom(now, now)) {
				alertedAt.push(now - T0);
				taken.push(sent);
			}
		}

		assert.deepEqual(alertedAt, [10 * MINUTE, 30 * MINUTE, 90 * MINUTE]);
		const details = detailsOf(taken[0]);
		assert.equal(details.reason, "idle");
		assert.equal(details.tool, "bash");
		assert.deepEqual(
			taken.map((sent) => detailsOf(sent).alert),
			[1, 2, 3],
			"each follow-up counts against the task budget",
		);
		assert.equal(details.alertsPerTask, 4);
		assert.match(textOf(taken[0]), /^Subagent builder-\d+ \[i\d+\] \(worker\): no activity for 10m \(/);
		assert.match(
			textOf(taken[0]),
			/If it stays silent, the next idle alert for this call comes after 30m of silence, if this task has an idle alert left for it\./,
		);
		assert.match(textOf(taken[1]), /no activity for 30m \(the alert limit is 10m\)/);
		assert.match(textOf(taken[1]), /the next idle alert for this call comes after 90m of silence, if/);
		assert.match(textOf(taken[2]), /This is the last idle alert for this call\./);
	});

	void it("waits 3 times longer for each follow-up, from whatever limit the first alert used", () => {
		const alertTimes = (child: RunningSubagent, call: ChildRunningTool) => {
			resetSubagentStateForTest();
			startObservationTask(undefined);
			setRunningSubagentForTest(child);
			writeState(child, { runningTools: [call] });
			const alertedAt: number[] = [];

			for (let now = T0; now <= T0 + 200 * MINUTE; now += POLL_MS) {
				if (pollsFrom(now, now, { setting: parseIdleAlertSetting("120") }).length > 0) alertedAt.push(now - T0);
			}

			return alertedAt;
		};

		assert.deepEqual(
			[
				alertTimes(runningChild({ idleAlertSeconds: 60 }), bashCall()),
				alertTimes(runningChild(), bashCall()),
				alertTimes(runningChild(), bashCall({ declaredLimitMs: 20 * MINUTE })),
				alertTimes(runningChild({ idleAlertSeconds: 0 }), bashCall()),
			],
			[
				[MINUTE, 3 * MINUTE, 9 * MINUTE],
				[2 * MINUTE, 6 * MINUTE, 18 * MINUTE],
				[21 * MINUTE, 63 * MINUTE, 189 * MINUTE],
				[],
			],
		);
	});

	void it("sends one alert, the latest step reached, for a silence held back past several steps", () => {
		startObservationTask(undefined);
		const awaited = runningChild({ allowSteerDelivery: false });
		writeState(awaited, { runningTools: [bashCall()] });
		assert.equal(pollsFrom(T0, T0 + 2 * 60 * MINUTE).length, 0, "held while the parent waits for the result");

		awaited.allowSteerDelivery = true;
		const taken = pollsFrom(T0 + 2 * 60 * MINUTE + POLL_MS, T0 + 6 * 60 * MINUTE);

		assert.equal(taken.length, 1, "not a burst of the steps it passed");
		assert.match(textOf(taken[0]), /This is the last idle alert for this call\./);
	});

	void it("shows the crossed limit, not the extra second of polls that each land 3 ms late (600.9 s at the alert)", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall()] });
		const lateEachPollMs = 3;
		const taken = pollsFrom(T0, T0 + 11 * MINUTE, {}, POLL_MS + lateEachPollMs);

		assert.equal(taken.length, 1);
		const details = detailsOf(taken[0]);
		assert.equal(
			details.reason === "idle" ? details.silenceMs : undefined,
			600_900,
			"the details keep the exact count",
		);
		assert.match(textOf(taken[0]), /no activity for 10m \(/);
	});

	void it("restarts the count on any progress: activity, a new output line, or a new call", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall()] });
		assert.equal(pollsFrom(T0, T0 + 8 * MINUTE).length, 0);

		writeState(child, { lastActivityAt: T0 + 8 * MINUTE, runningTools: [bashCall({ outputRevision: 1 })] });
		assert.equal(pollsFrom(T0 + 8 * MINUTE + POLL_MS, T0 + 17 * MINUTE).length, 0, "9 minutes since the output");
		assert.equal(pollsFrom(T0 + 17 * MINUTE + POLL_MS, T0 + 19 * MINUTE).length, 1);
	});

	void it("keeps a call's step across activity: output after an alert restarts the silence, and the next alert waits for the next step", () => {
		startObservationTask(undefined);
		const child = runningChild();

		const printOneLine = (at: number, revision: number) =>
			writeState(child, { lastActivityAt: at, runningTools: [bashCall({ outputRevision: revision })] });

		writeState(child, { runningTools: [bashCall()] });
		const alertedAt: number[] = [];

		const record = (from: number, to: number) => {
			for (let now = from; now <= to; now += POLL_MS) if (pollsFrom(now, now).length > 0) alertedAt.push(now - T0);
		};

		record(T0, T0 + 12 * MINUTE - POLL_MS);
		printOneLine(T0 + 12 * MINUTE, 1);
		record(T0 + 12 * MINUTE, T0 + 60 * MINUTE - POLL_MS);
		printOneLine(T0 + 60 * MINUTE, 2);
		record(T0 + 60 * MINUTE, T0 + 5 * 60 * MINUTE);

		assert.deepEqual(alertedAt, [10 * MINUTE, 42 * MINUTE, 150 * MINUTE]);
	});

	void it("adds at most 4 s per poll: a machine sleep, a clock step or a late poll alerts no one", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall()] });
		pollsFrom(T0, T0 + MINUTE);

		const taken = [
			...pollsFrom(T0 + 9 * 60 * MINUTE, T0 + 9 * 60 * MINUTE),
			...pollsFrom(T0 + 2 * MINUTE, T0 + 2 * MINUTE + 30 * SECOND),
			...pollsFrom(T0 + 3 * 60 * MINUTE, T0 + 3 * 60 * MINUTE + 30 * SECOND),
		];

		assert.equal(taken.length, 0, "an 8-hour sleep, a clock step back and one forward add seconds, not hours");
	});

	void it("never alerts on a codemode script between nested calls that print (review repro R1)", (t) => {
		startObservationTask(undefined);
		const child = recordedChild(t);
		child.emit(start("call-1", "codemode", { code: "for (const p of pkgs) await tools.bash({ command: p })" }));
		child.emit(codemodePublish("call-1"));

		for (let n = 1; n <= 13; n++) {
			child.emit(start(`call-1/${n}`, "bash", { command: `npm test -w pkg${n}` }, "call-1"));

			for (let line = 0; line < 6; line++) {
				child.elapse(9 * SECOND);
				child.emit(output(`call-1/${n}`, "bash", `ok ${line}`, "call-1"));
			}

			child.elapse(2 * SECOND);
			child.emit(end(`call-1/${n}`, "bash", "call-1"));
			child.emit(codemodePublish("call-1"));
		}

		assert.equal(idleOnly(child.taken).length, 0);
	});

	void it("never alerts on a script whose nested calls end too fast to show in the state file", (t) => {
		startObservationTask(undefined);
		const child = recordedChild(t);
		child.emit(start("call-1", "codemode", { code: "for (const f of files) await tools.read({ path: f })" }));

		for (let n = 1; n <= 30; n++) {
			child.elapse(30 * SECOND);
			child.emit(start(`call-1/${n}`, "read", { path: `f${n}` }, "call-1"));
			child.emit(end(`call-1/${n}`, "read", "call-1"));
		}

		assert.equal(idleOnly(child.taken).length, 0);
	});

	void it("alerts on a codemode script stuck in its own code after its nested calls ended", (t) => {
		startObservationTask(undefined);
		const child = recordedChild(t);
		child.emit(start("call-1", "codemode", { code: "await tools.read({ path: 'a' }); while (true) {}" }));
		child.emit(start("call-1/1", "read", { path: "a" }, "call-1"));
		child.elapse(SECOND);
		child.emit(end("call-1/1", "read", "call-1"));
		child.elapse(9 * MINUTE + 50 * SECOND);
		assert.equal(idleOnly(child.taken).length, 0);

		child.elapse(MINUTE);
		assert.deepEqual(
			idleOnly(child.taken).map((sent) => detailsOf(sent).tool),
			["codemode"],
		);
		assert.match(textOf(child.taken[0]), /An interrupt stops the whole script with its nested calls/);
		assert.doesNotMatch(textOf(child.taken[0]), /kind: "background"/, "only a long bash call can be moved");
	});

	void it("never alerts on a background job run through a replaced bash while the child works (review repro R2)", (t) => {
		startObservationTask(undefined);
		const child = recordedChild(t);
		child.emit(start("call-2", "exec_command", { action: "start", command: "npm run build" }));
		child.emit(start("call-2/1", "bash", { command: "npm run build" }, "call-2"));
		child.emit(end("call-2", "exec_command"));

		for (let minute = 0; minute < 15; minute++) {
			child.elapse(MINUTE);
			child.emit(start(`call-r${minute}`, "read", { path: "a.ts" }));
			child.elapse(100);
			child.emit(end(`call-r${minute}`, "read"));
		}

		child.elapse(11 * MINUTE);
		assert.equal(idleOnly(child.taken).length, 0, "nor while the child waits for its model beside the job");
	});

	void it("never alerts on a child printing every 20 s, nor on calls that wait for an agent or a person", (t) => {
		startObservationTask(undefined);
		const child = recordedChild(t);
		child.emit(start("call-1", "bash", { command: "./slow-build.sh" }));

		for (let line = 0; line < 45; line++) {
			child.elapse(20 * SECOND);
			child.emit(output("call-1", "bash", `step ${line}`));
		}

		child.emit(end("call-1", "bash"));
		child.elapse(POLL_MS);
		assert.equal(idleOnly(child.taken).length, 0, "a call that prints is not idle");

		for (const name of ["subagent_wait_answer", "subagent", "exec_command", "ask_user"]) {
			const quiet = runningChild();
			writeState(quiet, { runningTools: [bashCall({ name, args: "{}" })] });
		}

		const viaScript = runningChild();
		writeState(viaScript, {
			runningTools: [
				bashCall({ name: "codemode", args: '{"code":"await tools.ask_user({})"}' }),
				bashCall({ id: "call-1/1", name: "ask_user", args: "{}", parentId: "call-1" }),
			],
		});

		assert.equal(idleOnly(pollsFrom(Date.now(), Date.now() + 20 * MINUTE)).length, 0);
	});

	void it("waits for a declared limit plus 60 s, and at most an hour for a unit mistake", () => {
		startObservationTask(undefined);
		const honest = runningChild();
		writeState(honest, { runningTools: [bashCall({ declaredLimitMs: 20 * MINUTE })] });
		const mistaken = runningChild();
		writeState(mistaken, { runningTools: [bashCall({ declaredLimitMs: 120_000 * SECOND })] });
		const short = runningChild();
		writeState(short, { runningTools: [bashCall({ declaredLimitMs: MINUTE })] });

		const firstAlert = new Map<string, number>();

		for (let now = T0; now <= T0 + 61 * MINUTE; now += POLL_MS) {
			for (const sent of pollsFrom(now, now))
				if (!firstAlert.has(detailsOf(sent).id)) firstAlert.set(detailsOf(sent).id, now - T0);
		}

		assert.deepEqual(
			[honest, mistaken, short].map((child) => firstAlert.get(child.id)),
			[21 * MINUTE, 60 * MINUTE, 10 * MINUTE],
		);
	});

	void it("counts alerts per command and generation: the same quiet command run again does not restart at the first step", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall()] });
		const first = pollsFrom(T0, T0 + 11 * MINUTE);

		writeState(child, { lastActivityAt: T0 + 12 * MINUTE, runningTools: [bashCall({ id: "call-9" })] });
		const again = pollsFrom(T0 + 12 * MINUTE, T0 + 23 * MINUTE);

		writeState(child, {
			lastActivityAt: T0 + 24 * MINUTE,
			runningTools: [bashCall({ id: "call-10", args: '{"command":"make"}' })],
		});
		const other = pollsFrom(T0 + 24 * MINUTE, T0 + 35 * MINUTE);

		writeState(child, {
			generation: `${process.pid}.2`,
			lastActivityAt: T0 + 36 * MINUTE,
			runningTools: [bashCall({ id: "call-1" })],
		});
		const resumed = pollsFrom(T0 + 36 * MINUTE, T0 + 47 * MINUTE);

		assert.deepEqual([first.length, again.length, other.length, resumed.length], [1, 0, 1, 1]);
	});

	void it("has its own budget of 4 per task, kept with the task, beside the 8 loop alerts", () => {
		const observerSession = join(createTestDir(), "parent.jsonl");
		startObservationTask(observerSession);
		const looping = runningChild();
		writeState(looping, {
			callStreak: { kind: "same-failure", name: "flaky_probe", args: "{}", count: 4 },
			runningTools: [bashCall()],
		});

		for (let index = 0; index < 5; index++) writeState(runningChild(), { runningTools: [bashCall()] });

		const taken = pollsFrom(T0, T0 + 11 * MINUTE);
		const idle = idleOnly(taken);

		assert.deepEqual(
			idle.map((sent) => detailsOf(sent).alert),
			[1, 2, 3, 4],
		);
		assert.match(textOf(idle[3]), /Idle alert 4 of at most 4 in this task\.$/);
		assert.deepEqual(
			taken.filter((sent) => detailsOf(sent).reason === "same-failure").map((sent) => detailsOf(sent).id),
			[looping.id],
			"the loop alert still goes out, from its own budget",
		);
		const budget = readTaskBudgetSidecar(observerSession);
		assert.deepEqual(budget.kind === "ok" ? [budget.budget.attentionAlerts, budget.budget.idleAlerts] : budget, [1, 4]);
	});

	void it("announces no follow-up on the alert that spends the task's idle budget (review F1)", () => {
		startObservationTask(undefined);
		const hung = runningChild();
		writeState(hung, { runningTools: [bashCall()] });
		assert.equal(pollsFrom(T0, T0 + 91 * MINUTE).length, 3, "one hung call takes 3 of the 4");

		const next = runningChild();
		const later = T0 + 92 * MINUTE;
		writeState(next, { lastActivityAt: later, runningTools: [bashCall({ startedAt: later })] });
		const taken = pollsFrom(later, later + 5 * 60 * MINUTE);

		assert.equal(taken.length, 1);
		const details = detailsOf(taken[0]);
		assert.equal(details.reason === "idle" ? details.nextThresholdMs : "not idle", undefined);
		assert.doesNotMatch(textOf(taken[0]), /the next idle alert for this call comes after/);
		assert.match(
			textOf(taken[0]),
			/This is the last idle alert of this task: no more come for this call or any other\./,
		);
	});

	void it("keeps the task's last idle alert for a call that has not had one: follow-ups never take it (review F2)", () => {
		startObservationTask(undefined);
		const first = runningChild();
		const second = runningChild();
		writeState(first, { runningTools: [bashCall()] });
		writeState(second, { runningTools: [bashCall({ args: '{"command":"second"}' })] });
		const together = pollsFrom(T0, T0 + 3 * 60 * MINUTE);

		assert.deepEqual(
			together.map((sent) => [detailsOf(sent).id, detailsOf(sent).alert]),
			[
				[first.id, 1],
				[second.id, 2],
				[first.id, 3],
			],
			"the second call's 30m follow-up would take the last alert, so it is held back",
		);
		assert.match(
			textOf(together[2]),
			/No more idle alerts come for this call in this task: the last one is kept for a call that has not had one\./,
		);

		const third = runningChild();
		const later = T0 + 3 * 60 * MINUTE + POLL_MS;
		writeState(third, {
			lastActivityAt: later,
			runningTools: [bashCall({ args: '{"command":"third"}', startedAt: later })],
		});
		const late = pollsFrom(later, later + 11 * MINUTE);

		assert.deepEqual(
			late.map((sent) => [detailsOf(sent).id, detailsOf(sent).alert]),
			[[third.id, 4]],
			"a call that starts hanging later still gets its first alert",
		);
	});

	void it("is held while the parent waits for the child's result, and goes out when the wait ends", () => {
		startObservationTask(undefined);
		const awaited = runningChild({ allowSteerDelivery: false });
		writeState(awaited, { runningTools: [bashCall()] });
		assert.equal(pollsFrom(T0, T0 + 12 * MINUTE).length, 0);

		awaited.allowSteerDelivery = true;
		assert.equal(pollsFrom(T0 + 12 * MINUTE + POLL_MS, T0 + 12 * MINUTE + POLL_MS).length, 1);
	});

	void it("follows the agent's own idle-alert field first, then PI_SUBAGENT_IDLE_ALERT, then 10 minutes", () => {
		startObservationTask(undefined);
		const off = runningChild({ idleAlertSeconds: 0 });
		const ownMinute = runningChild({ idleAlertSeconds: 60 });
		const byDefault = runningChild();

		for (const child of [off, ownMinute, byDefault]) writeState(child, { runningTools: [bashCall()] });

		const alerted = (setting: IdleAlertSetting) => {
			startObservationTask(undefined);
			const taken = pollsFrom(T0, T0 + 11 * MINUTE, { setting });

			for (const child of [off, ownMinute, byDefault])
				writeState(child, { generation: String(Math.random()), runningTools: [bashCall()] });

			return [...new Set(taken.map((sent) => detailsOf(sent).id))].toSorted();
		};

		assert.deepEqual(alerted(parseIdleAlertSetting(undefined)), [ownMinute.id, byDefault.id].toSorted());
		assert.deepEqual(alerted(parseIdleAlertSetting("off")), [ownMinute.id]);
		assert.deepEqual(alerted(parseIdleAlertSetting("0")), [ownMinute.id]);
		assert.deepEqual(alerted(parseIdleAlertSetting(" 120 ")), [ownMinute.id, byDefault.id].toSorted());
		assert.deepEqual(
			alerted(parseIdleAlertSetting("10m")),
			[ownMinute.id],
			"an invalid value alerts on no child without its own field",
		);
	});

	void it("alerts on a second silent parallel call after the first was alerted (review F1)", () => {
		startObservationTask(undefined);
		const child = runningChild();
		const second = bashCall({ id: "call-2", args: '{"command":"second"}', startedAt: T0 + 1 });
		writeState(child, { runningTools: [bashCall(), second] });

		const alerted = pollsFrom(T0, T0 + 12 * MINUTE).map((sent) => detailsOf(sent).args);

		assert.deepEqual(
			alerted,
			[bashCall().args, second.args],
			"each silent call alerts once, the second after the first",
		);
	});

	void it("tells two long commands apart by their full arguments, not the 2 KB preview (review F2)", (t) => {
		startObservationTask(undefined);
		const child = recordedChild(t);
		const prefix = "x".repeat(3000);
		child.emit(start("call-a", "bash", { command: `${prefix} FIRST` }));
		child.elapse(11 * MINUTE);
		child.emit(end("call-a", "bash"));
		child.emit(start("call-b", "bash", { command: `${prefix} SECOND` }));
		child.elapse(11 * MINUTE);

		assert.equal(idleOnly(child.taken).length, 2);
	});

	void it("dedupes on the 2 KB preview for a state file written before full-argument hashes", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall()] });
		pollsFrom(T0, T0 + 11 * MINUTE);
		writeState(child, { lastActivityAt: T0 + 12 * MINUTE, runningTools: [bashCall({ id: "call-9" })] });

		assert.equal(pollsFrom(T0 + 12 * MINUTE, T0 + 23 * MINUTE).length, 0);
	});

	void it("parses PI_SUBAGENT_IDLE_ALERT strictly: whole seconds, 0 or off", () => {
		for (const zero of ["0", "00", "000", " 0000 "])
			assert.deepEqual(parseIdleAlertSetting(zero), { kind: "off" }, zero);

		assert.deepEqual(parseIdleAlertSetting(""), { kind: "seconds", seconds: 600 });
		assert.deepEqual(parseIdleAlertSetting("90"), { kind: "seconds", seconds: 90 });
		assert.deepEqual(parseIdleAlertSetting("off"), { kind: "off" });

		for (const raw of ["10m", "1.5", "-5", "true", "Off"]) {
			assert.deepEqual(parseIdleAlertSetting(raw), { kind: "invalid", raw }, raw);
		}
	});
});

function alertTextFor(overrides: Partial<IdleAlertOptions> = {}) {
	const taken = pollsFrom(T0, T0 + 10 * MINUTE, overrides);
	assert.equal(taken.length, 1);

	return textOf(taken[0]);
}

void describe("idle alerts: text and delivery", () => {
	afterEach(() => {
		resetSubagentStateForTest();
		delete process.env.PI_SUBAGENT_IDLE_ALERT;
	});

	void it("states the facts: the call, how long it ran, its last output lines escaped, and one handle", () => {
		startObservationTask(undefined);
		const child = runningChild();
		const lines = Array.from({ length: 7 }, (_, index) => `line ${index}`).join("\n");

		writeState(child, {
			runningTools: [
				bashCall({
					startedAt: T0 - 2 * MINUTE,
					args: JSON.stringify({ command: "./watch.sh --follow \u001b[2J" }),
					output: `${lines}\nwaiting \u0007for events`,
					outputAt: T0 - MINUTE,
					outputRevision: 3,
				}),
			],
		});

		const text = alertTextFor();
		const shown = text.split("\n");

		assert.equal(shown[1], "  bash  ./watch.sh --follow \\u001b[2J");
		assert.equal(shown[2], "  running 12m 0s; last output 11m 0s ago:");
		assert.deepEqual(shown.slice(3, 8), [
			"  | line 3",
			"  | line 4",
			"  | line 5",
			"  | line 6",
			"  | waiting \\u0007for events",
		]);
		assert.ok(text.includes(`subagent_message({ to: "${child.id}", kind: "interrupt"`));
		assert.ok(
			text.includes(
				`- If it may take this long but the child should go on: subagent_message({ to: "${child.id}", kind: "background", message: "<what to do meanwhile>" }) moves the command into a background job of the child.`,
			),
			"a long bash call can be moved (plan section 3)",
		);
		assert.ok(text.includes(`subagent_status({ who: "${child.id}" })`));
		assert.ok(
			text.includes(
				"do nothing; its result arrives by itself. Do not poll, and do not report a result of your own before it arrives.",
			),
		);
		assert.doesNotMatch(text, /visible terminal|already pending/);
	});

	void it("offers kill and resume to a parent without subagent_message, and says when an interrupt is pending", () => {
		startObservationTask(undefined);
		const child = runningChild({ mode: "interactive" });
		writeState(child, { runningTools: [bashCall()] });
		const noMessaging = alertTextFor({ canMessage: false });

		assert.doesNotMatch(noMessaging, /kind: "interrupt"/);
		assert.match(noMessaging, /stop it with subagent_kill, then subagent_resume it/);
		assert.match(noMessaging, /a person may be answering it there/);

		const pending = runningChild();
		writeState(pending, { runningTools: [bashCall()], interrupt: { letterId: "m-1", at: T0, stopped: [] } });
		const text = alertTextFor();

		assert.match(text, /An interrupt to it is already pending/);
		assert.doesNotMatch(text, /kind: "interrupt"/);
	});

	void it("names the declared limit beside the alert limit", () => {
		startObservationTask(undefined);
		const child = runningChild();
		writeState(child, { runningTools: [bashCall({ declaredLimitMs: 15 * MINUTE })] });
		const taken = pollsFrom(T0, T0 + 17 * MINUTE);

		assert.match(textOf(taken[0]), /no activity for 16m \(the alert limit is 16m; the call set its own limit of 15m\)/);
		const details = detailsOf(taken[0]);
		assert.equal(details.reason === "idle" ? details.declaredLimitMs : undefined, 15 * MINUTE);
	});

	void it("counts silence while the parent is in a run, wakes it once idle, and records without a turn after Escape", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		startObservationTask(undefined);
		const recorder = new ExtensionRecorder();
		recorder.setActiveTools(["subagent_message"]);
		installAttentionAlerts(recorder.api, POLL_MS);
		const ctx = extensionContext();
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		const busy = runningChild({ idleAlertSeconds: 60 });
		writeState(busy, { runningTools: [bashCall()] });

		const alerts = () =>
			recorder.sentMessages.filter((sent) => sent.message.customType === ATTENTION_ALERT_MESSAGE_TYPE);

		try {
			recorder.emit({ type: "agent_start" }, ctx);

			for (let poll = 0; poll < 31; poll++) t.mock.timers.tick(POLL_MS);
			assert.equal(alerts().length, 0, "nothing is sent during the run");

			recorder.emit({ type: "agent_settled", aborted: false }, ctx);
			t.mock.timers.tick(POLL_MS);
			assert.deepEqual(
				alerts().map((sent) => [detailsOf(sent).id, sent.options]),
				[[busy.id, { triggerTurn: true }]],
				"the silence counted during the run: the next poll wakes the parent",
			);
			assert.match(textOf(alerts()[0]), /kind: "interrupt"/, "the parent has subagent_message");

			recorder.emit({ type: "agent_start" }, ctx);
			recorder.emit({ type: "agent_settled", aborted: true }, ctx);
			const stopped = runningChild({ idleAlertSeconds: 60 });
			writeState(stopped, { runningTools: [bashCall()], lastActivityAt: Date.now() });

			for (let poll = 0; poll < 32; poll++) t.mock.timers.tick(POLL_MS);
		} finally {
			recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.deepEqual(
			alerts().map((sent) => sent.options),
			[{ triggerTurn: true }, { triggerTurn: false }],
		);
	});

	void it("keeps the silence count across /reload", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		startObservationTask(undefined);
		const ctx = extensionContext();
		const child = runningChild({ idleAlertSeconds: 60 });
		writeState(child, { runningTools: [bashCall()] });
		const before = new ExtensionRecorder();
		installAttentionAlerts(before.api, POLL_MS);
		before.emit({ type: "session_start", reason: "startup" }, ctx);

		for (let poll = 0; poll < 20; poll++) t.mock.timers.tick(POLL_MS);
		before.emit({ type: "session_shutdown", reason: "reload" }, ctx);
		const after = new ExtensionRecorder();
		installAttentionAlerts(after.api, POLL_MS);
		after.emit({ type: "session_start", reason: "reload" }, ctx);

		try {
			for (let poll = 0; poll < 11; poll++) t.mock.timers.tick(POLL_MS);
		} finally {
			after.emit({ type: "session_shutdown", reason: "quit" }, ctx);
		}

		assert.equal(before.sentMessages.length, 0);
		assert.equal(after.sentMessages.length, 1, "40 s before the reload and 22 s after it reach the 60 s limit");
	});

	void it("says at session start that an invalid PI_SUBAGENT_IDLE_ALERT turns its alerts off", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		process.env.PI_SUBAGENT_IDLE_ALERT = "10m";
		const recorder = new ExtensionRecorder();
		installAttentionAlerts(recorder.api, POLL_MS);
		const ctx = extensionContext();
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);
		recorder.emit({ type: "session_shutdown", reason: "quit" }, ctx);

		assert.deepEqual(
			recorder.sentMessages.map((sent) => [textOf(sent), sent.options]),
			[
				[
					'Idle alerts are off for children without their own idle-alert field: PI_SUBAGENT_IDLE_ALERT must be whole seconds, 0 or off, not "10m".',
					{ triggerTurn: false },
				],
			],
		);
	});
});
