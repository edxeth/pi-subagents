import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import { stopChildGroup } from "../../src/process/process-group-stop.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { createProcessGroupInspector } from "../../src/process/process-group-liveness.ts";
import { buildCompletedSubagentResult } from "../../src/child-run/state.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent, SubagentResult, SubagentTimeoutBudget } from "../../src/types.ts";
import { ChildWithPid } from "../support/child-with-pid.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";
import {
	errorWithCode,
	FAKE_GROUP_PID,
	groupGoneAt,
	GROUP_NEVER_ENDS,
	groupThatExists,
	PS_IS_MISSING,
} from "../support/fake-process-group.ts";
import { mockWatchClock } from "../support/watch-clock.ts";

const SLOW_SCAN_MS = 2000;

const PRODUCTION_ESCALATION_MS = 5000;

const CONFIRMATION_MS = 1000;

const dirs: string[] = [];

function psFailsSlowly() {
	return new Promise<string>((_resolve, reject) => {
		setTimeout(() => reject(errorWithCode("ETIMEDOUT")), SLOW_SCAN_MS);
	});
}

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(
	childProcess: ChildProcess,
	timeoutBudget: SubagentTimeoutBudget | undefined,
	overrides: Partial<RunningSubagent> = {},
) {
	const runningSubagent: RunningSubagent = {
		id: "deadline-child",
		name: "deadline-child",
		task: "Run a notebook kernel",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile: makeSession(),
		timeoutBudget,
		childProcess,
		...overrides,
	};

	return runningSubagent;
}

async function watchWrapUpWithoutRestartCapability(noSession: boolean) {
	const child = new ChildProcess();
	const signals: Array<NodeJS.Signals> = [];
	const running = makeRunning(child, { timeoutSeconds: 2 }, { timeoutWarnThreshold: 50, noSession });

	const result = await watchBackgroundSubagentWithRuntime(
		running,
		{
			restartForTimeoutWrapUp: refuseWrapUpRestart,
			terminateBackgroundChildProcess(_current, signal) {
				signals.push(signal);

				if (signal !== "SIGTERM") return;
				writeSubagentExitSidecar(running.sessionFile, { type: "done" });
				child.emit("exit", 0);
			},
		},
		new AbortController().signal,
	);

	return { signals, result, sessionFile: running.sessionFile };
}

interface TrackedPromise<T> {
	settledAt: () => number | undefined;
	value: Promise<T>;
}

function trackSettled<T>(promise: Promise<T>) {
	let settledAt: number | undefined;

	const value = promise.then((result) => {
		settledAt = Date.now();

		return result;
	});

	const result: TrackedPromise<T> = { settledAt: () => settledAt, value };

	return result;
}

void describe("background shutdown deadlines", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("sends SIGKILL at the grace deadline while a failing scan is still running", async (t) => {
		const clock = mockWatchClock(t);
		const startedAt = Date.now();
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const signals: Array<{ signal: NodeJS.Signals; at: number }> = [];
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: startedAt - 2000 });

		const watching = trackSettled(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess(_current, signal) {
						signals.push({ signal, at: Date.now() - startedAt });

						if (signal !== "SIGTERM") return;
						writeSubagentExitSidecar(running.sessionFile, { type: "done", outputTokens: 7 });
						child.emit("exit", 143);
					},
				},
				new AbortController().signal,
				{ processProbe: GROUP_NEVER_ENDS, readProcessTable: psFailsSlowly },
			),
		);

		await clock.advance(PRODUCTION_ESCALATION_MS + CONFIRMATION_MS + 500);
		const kill = signals.find((entry) => entry.signal === "SIGKILL");

		assert.ok(kill, "the group was never force-killed");
		assert.ok(
			kill.at >= PRODUCTION_ESCALATION_MS && kill.at < PRODUCTION_ESCALATION_MS + 100,
			`SIGKILL at ${kill.at}ms`,
		);

		assert.notEqual(watching.settledAt(), undefined, "no verdict was delivered by the cleanup deadline");
		const result = await watching.value;
		const settledAfter = (watching.settledAt() ?? Number.POSITIVE_INFINITY) - startedAt;

		assert.ok(
			settledAfter <= PRODUCTION_ESCALATION_MS + CONFIRMATION_MS + 100,
			`the verdict waited for the scan: ${settledAfter}ms`,
		);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(result.outputTokens, 7, "the captured exit metadata survives the unconfirmed verdict");
	});

	void it("settles a killed child whose leader never exits instead of waiting forever", async (t) => {
		const clock = mockWatchClock(t);
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: Date.now() - 2000 });

		const result = await clock.settle(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess(_current, signal) {
						signals.push(signal);
					},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: 100, processProbe: GROUP_NEVER_ENDS, readProcessTable: PS_IS_MISSING },
			),
			3000,
			"leader that never exits",
		);

		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
		assert.notEqual(result.exitCode, 0);
	});

	void it("starts no replacement after a leader that never exits during a wrap-up", async (t) => {
		const clock = mockWatchClock(t);
		const child = new ChildWithPid(FAKE_GROUP_PID);
		let restarts = 0;
		const running = makeRunning(child, { timeoutSeconds: 4 }, { timeoutWarnThreshold: 25 });

		const result = await clock.settle(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					terminateBackgroundChildProcess() {},
					async restartForTimeoutWrapUp() {
						restarts += 1;
					},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: 100, processProbe: GROUP_NEVER_ENDS, readProcessTable: PS_IS_MISSING },
			),
			4000,
			"wrap-up with a leader that never exits",
		);

		assert.equal(restarts, 0);
		assert.equal(result.timeoutKillFailed, true);
		assert.match(result.error ?? "", /could not be confirmed stopped/);
	});

	void it("keeps a failing scan from delaying SIGKILL or the verdict when stopping a replacement", async (t) => {
		const clock = mockWatchClock(t);
		const startedAt = Date.now();
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const signals: Array<{ signal: NodeJS.Signals; at: number }> = [];
		const inspector = createProcessGroupInspector({ processProbe: GROUP_NEVER_ENDS, readProcessTable: psFailsSlowly });

		const stopping = trackSettled(
			stopChildGroup(child, {
				inspector,
				send: (signal) => signals.push({ signal, at: Date.now() - startedAt }),
				escalationMs: PRODUCTION_ESCALATION_MS,
			}),
		);

		await clock.advance(PRODUCTION_ESCALATION_MS + CONFIRMATION_MS + 500);
		assert.notEqual(stopping.settledAt(), undefined, "no verdict was reached by the cleanup deadline");
		const stopped = await stopping.value;
		const kill = signals.find((entry) => entry.signal === "SIGKILL");

		assert.deepEqual(
			signals.map((entry) => entry.signal),
			["SIGTERM", "SIGKILL"],
		);
		assert.ok(kill && kill.at >= PRODUCTION_ESCALATION_MS && kill.at < PRODUCTION_ESCALATION_MS + 100);
		assert.ok(
			(stopping.settledAt() ?? Number.POSITIVE_INFINITY) - startedAt <=
				PRODUCTION_ESCALATION_MS + CONFIRMATION_MS + 100,
		);
		assert.equal(stopped, false);
	});

	void it("keeps the unconfirmed cleanup in the cancellation when a wrap-up replacement cannot be stopped", async (t) => {
		const clock = mockWatchClock(t);
		const first = new ChildProcess();
		const replacement = new ChildWithPid(FAKE_GROUP_PID);
		const controller = new AbortController();

		const running = makeRunning(
			first,
			{ timeoutSeconds: 4 },
			{ timeoutWarnThreshold: 25, abortController: controller },
		);

		const result = await clock.settle(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					terminateBackgroundChildProcess(current) {
						if (current.childProcess === first) first.emit("exit", 0);
					},
					async restartForTimeoutWrapUp(current) {
						current.childProcess = replacement;
						controller.abort();
					},
				},
				controller.signal,
				{ timeoutKillEscalationMs: 100, processProbe: GROUP_NEVER_ENDS, readProcessTable: PS_IS_MISSING },
			),
			5000,
			"aborted wrap-up replacement",
		);

		assert.equal(result.error, "cancelled");
		assert.equal(result.timeoutKillFailed, true);
		assert.notEqual(result.exitCode, 0);
		assert.equal(buildCompletedSubagentResult(running, result).status, "cancelled");
	});

	void it("reports an aborted child with a captured ping as cancelled when its group cannot be confirmed stopped", async (t) => {
		const clock = mockWatchClock(t);
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const controller = new AbortController();
		const running = makeRunning(child, undefined, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess() {},
			},
			controller.signal,
			{ timeoutKillEscalationMs: 100, processProbe: GROUP_NEVER_ENDS, readProcessTable: PS_IS_MISSING },
		);

		writeSubagentExitSidecar(running.sessionFile, {
			type: "ping",
			name: "deadline-child",
			message: "Please help with the task.",
			outputTokens: 42,
			contextTokens: 17,
			contextWindow: 100,
		});
		controller.abort();
		child.emit("exit", 0);
		const result: SubagentResult = await clock.settle(resultPromise, 3000, "aborted pinging child");

		assert.equal(result.ping, undefined);
		assert.equal(result.outputTokens, 42);
		assert.equal(result.contextTokens, 17);
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(result.error, "cancelled");
		assert.notEqual(result.exitCode, 0);
		assert.equal(buildCompletedSubagentResult(running, result).status, "cancelled");
	});

	void it("still finishes at once when the group is proven stopped", async (t) => {
		const clock = mockWatchClock(t);
		const child = new ChildWithPid(FAKE_GROUP_PID);
		let exists = true;

		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: Date.now() - 2000 });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess(_current, signal) {
					if (signal !== "SIGTERM") return;
					exists = false;
					child.emit("exit", 143);
				},
			},
			new AbortController().signal,
			{
				processProbe: groupThatExists(() => exists),
				readProcessTable: PS_IS_MISSING,
			},
		);

		const result = await clock.settle(resultPromise, 100, "stopped group");

		assert.equal(result.timeoutKillFailed, undefined);
		assert.equal(result.timedOut, "timeout");
	});

	void it("files a leader's captured exit as clean when its group is proven stopped at the cleanup deadline", async (t) => {
		const clock = mockWatchClock(t);
		const startedAt = Date.now();
		const stopsAt = startedAt + PRODUCTION_ESCALATION_MS + CONFIRMATION_MS;
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: startedAt - 2000 });

		const watching = trackSettled(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess(_current, signal) {
						if (signal === "SIGTERM") child.emit("exit", 143);
					},
				},
				new AbortController().signal,
				{ processProbe: groupGoneAt(stopsAt), readProcessTable: PS_IS_MISSING },
			),
		);

		await clock.advance(stopsAt - startedAt - 100);
		assert.equal(watching.settledAt(), undefined, "a group that may still run keeps the verdict pending");

		await clock.advance(200);
		const result = await watching.value;

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.exitCode, 143);
		assert.equal(result.timeoutKillFailed, undefined, "a group proven stopped is not an unconfirmed stop");
	});

	void it("leaves the verdict to the next poll when the group is proven stopped before the leader reports an exit", async (t) => {
		const clock = mockWatchClock(t);
		const startedAt = Date.now();
		const escalationMs = 5100;
		const stopsAt = startedAt + escalationMs + CONFIRMATION_MS;
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: startedAt - 2000 });

		const watching = trackSettled(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess() {},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: escalationMs, processProbe: groupGoneAt(stopsAt), readProcessTable: PS_IS_MISSING },
			),
		);

		await clock.advance(stopsAt - startedAt + 50);
		assert.equal(watching.settledAt(), undefined, "the cleanup deadline must not file a stopped group as unconfirmed");

		await clock.advance(1000);
		const result = await watching.value;

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, undefined);
	});

	void it("files a wrap-up that cannot start as a failure that keeps the original deadline", async (t) => {
		const clock = mockWatchClock(t);

		const [withSession, standalone] = await clock.settle(
			Promise.all([watchWrapUpWithoutRestartCapability(false), watchWrapUpWithoutRestartCapability(true)]),
			4000,
			"wrap-up restart unavailable",
		);

		for (const { signals, result } of [withSession, standalone]) {
			assert.deepEqual(signals, ["SIGTERM"]);
			assert.equal(result.exitCode, 1);
			assert.equal(result.error, "Timeout wrap-up restart is unavailable.");
			assert.match(result.summary, /wrap-up continuation failed to start: Timeout wrap-up restart is unavailable\./);
			assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 2, threshold: 50 });
		}

		assert.equal(withSession.result.sessionFile, withSession.sessionFile);
		assert.equal(standalone.result.sessionFile, undefined, "a no-session child has no session to name");
	});

	void it("stops after SIGTERM, with no SIGKILL and no failure record, once the group is gone", async (t) => {
		const clock = mockWatchClock(t);
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const signals: NodeJS.Signals[] = [];
		let exists = true;

		const inspector = createProcessGroupInspector({
			processProbe: groupThatExists(() => exists),
			readProcessTable: PS_IS_MISSING,
		});

		const stopped = await clock.settle(
			stopChildGroup(child, {
				inspector,
				send(signal) {
					signals.push(signal);
					exists = false;
				},
				escalationMs: PRODUCTION_ESCALATION_MS,
			}),
			1000,
			"group already gone",
		);

		assert.deepEqual(signals, ["SIGTERM"]);
		assert.equal(stopped, true);
	});

	void it("refuses to watch a child that was never launched", async () => {
		const running = makeRunning(new ChildWithPid(FAKE_GROUP_PID), undefined, { childProcess: undefined });

		await assert.rejects(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess() {},
				},
				new AbortController().signal,
			),
			/A background watch needs a launched child process\./,
		);
	});
});
