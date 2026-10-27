import { ChildProcess } from "node:child_process";
import { mock } from "node:test";
import { terminateBackgroundGeneration } from "../../src/runtime/background-shutdown.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { createProcessGroupInspector, type ProcessProbe } from "../../src/runtime/process-group-liveness.ts";
import { buildCompletedSubagentResult } from "../../src/runtime/state.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent, SubagentResult, SubagentTimeoutBudget } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

/**
 * A pid no real process can have (above Linux and macOS pid limits), so the
 * runtime's real group signal on abort cannot reach anything. The group probe
 * and the process table are injected: the group always "exists".
 */
const UNREACHABLE_PID = 42_424_242;

/** The production `ps` timeout, which is how long a failing scan can take. */
const SLOW_SCAN_MS = 2000;

const PRODUCTION_ESCALATION_MS = 5000;

const CONFIRMATION_MS = 1000;

const dirs: string[] = [];

const alwaysExists: ProcessProbe = {
	platform: "linux",
	kill: () => true,
};

function errorWithCode(code: string): Error {
	return Object.assign(new Error(code), { code });
}

/** A group the kernel reports as existing until `stopsAt`, as read from the fake clock. */
function groupGoneAt(stopsAt: number): ProcessProbe {
	return {
		platform: "linux",
		kill() {
			if (Date.now() >= stopsAt) throw errorWithCode("ESRCH");

			return true;
		},
	};
}

function psIsMissing(): Promise<string> {
	return Promise.reject(errorWithCode("ENOENT"));
}

/** Fails only after the scan timeout, as a hung or timed-out `ps` does. */
function psFailsSlowly(): Promise<string> {
	return new Promise((_resolve, reject) => {
		setTimeout(() => reject(errorWithCode("ETIMEDOUT")), SLOW_SCAN_MS);
	});
}

function childWithPid(pid = UNREACHABLE_PID): ChildProcess {
	const child = new ChildProcess();
	Object.defineProperty(child, "pid", { value: pid });

	return child;
}

function makeSession(): string {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(
	childProcess: ChildProcess,
	timeoutBudget: SubagentTimeoutBudget | undefined,
	overrides: Partial<RunningSubagent> = {},
): RunningSubagent {
	return {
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
}

function settleWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`did not settle within ${ms}ms: ${label}`)), ms);
			timer.unref?.();
		}),
	]);
}

/**
 * Runs a child past its warning threshold under a runtime that cannot restart
 * it, so the report-only continuation cannot start.
 */
async function watchWrapUpWithoutRestartCapability(noSession: boolean) {
	const child = new ChildProcess();
	const signals: Array<NodeJS.Signals> = [];
	const running = makeRunning(child, { timeoutSeconds: 2 }, { timeoutWarnThreshold: 50, noSession });

	const result = await settleWithin(
		watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);

					if (signal !== "SIGTERM") return;
					writeSubagentExitSidecar(running.sessionFile, { type: "done" });
					child.emit("exit", 0);
				},
			},
			new AbortController().signal,
		),
		4000,
		"wrap-up restart unavailable",
	);

	return { signals, result, sessionFile: running.sessionFile };
}

/**
 * Advances the fake clock in small steps and lets promise callbacks run between
 * steps, so timers, scan rejections and continuations interleave as they do in
 * production instead of all firing inside one `tick`.
 */
async function advanceClock(ms: number): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 25) {
		mock.timers.tick(25);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

interface TrackedPromise<T> {
	settledAt: () => number | undefined;
	value: Promise<T>;
}

function trackSettled<T>(promise: Promise<T>): TrackedPromise<T> {
	let settledAt: number | undefined;

	const value = promise.then((result) => {
		settledAt = Date.now();

		return result;
	});

	return { settledAt: () => settledAt, value };
}

void describe("background shutdown deadlines", () => {
	afterEach(() => {
		mock.timers.reset();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("sends SIGKILL at the grace deadline while a failing scan is still running", async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
		const startedAt = Date.now();
		const child = childWithPid();
		const signals: Array<{ signal: NodeJS.Signals; at: number }> = [];
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: startedAt - 2000 });

		const watching = trackSettled(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess(_current, signal) {
						signals.push({ signal, at: Date.now() - startedAt });

						if (signal !== "SIGTERM") return;
						writeSubagentExitSidecar(running.sessionFile, { type: "done", outputTokens: 7 });
						child.emit("exit", 143);
					},
				},
				new AbortController().signal,
				{ processProbe: alwaysExists, readProcessTable: psFailsSlowly },
			),
		);

		await advanceClock(PRODUCTION_ESCALATION_MS + CONFIRMATION_MS + 500);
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

	void it("settles a killed child whose leader never exits instead of waiting forever", async () => {
		const child = childWithPid();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: Date.now() - 2000 });

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess(_current, signal) {
						signals.push(signal);
					},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: 100, processProbe: alwaysExists, readProcessTable: psIsMissing },
			),
			3000,
			"leader that never exits",
		);

		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
		assert.notEqual(result.exitCode, 0);
	});

	void it("starts no replacement after a leader that never exits during a wrap-up", async () => {
		const child = childWithPid();
		let restarts = 0;
		const running = makeRunning(child, { timeoutSeconds: 4 }, { timeoutWarnThreshold: 25 });

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess() {},
					async restartForTimeoutWrapUp() {
						restarts += 1;
					},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: 100, processProbe: alwaysExists, readProcessTable: psIsMissing },
			),
			4000,
			"wrap-up with a leader that never exits",
		);

		assert.equal(restarts, 0);
		assert.equal(result.timeoutKillFailed, true);
		assert.match(result.error ?? "", /could not be confirmed stopped/);
	});

	void it("keeps a failing scan from delaying SIGKILL or the verdict when stopping a replacement", async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
		const startedAt = Date.now();
		const child = childWithPid();
		const signals: Array<{ signal: NodeJS.Signals; at: number }> = [];
		const running = makeRunning(child, undefined, {});
		const inspector = createProcessGroupInspector({ processProbe: alwaysExists, readProcessTable: psFailsSlowly });

		const stopping = trackSettled(
			terminateBackgroundGeneration(
				running,
				{
					terminateBackgroundChildProcess(_current, signal) {
						signals.push({ signal, at: Date.now() - startedAt });
					},
				},
				PRODUCTION_ESCALATION_MS,
				inspector,
			),
		);

		await advanceClock(PRODUCTION_ESCALATION_MS + CONFIRMATION_MS + 500);
		assert.notEqual(stopping.settledAt(), undefined, "no verdict was reached by the cleanup deadline");
		await stopping.value;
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
		assert.equal(running.timeoutKillFailed, true);
	});

	void it("keeps the unconfirmed cleanup in the cancellation when a wrap-up replacement cannot be stopped", async () => {
		const first = new ChildProcess();
		const replacement = childWithPid();
		const controller = new AbortController();

		const running = makeRunning(
			first,
			{ timeoutSeconds: 4 },
			{ timeoutWarnThreshold: 25, abortController: controller },
		);

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess(current) {
						if (current.childProcess === first) first.emit("exit", 0);
					},
					async restartForTimeoutWrapUp(current) {
						current.childProcess = replacement;
						controller.abort();
					},
				},
				controller.signal,
				{ timeoutKillEscalationMs: 100, processProbe: alwaysExists, readProcessTable: psIsMissing },
			),
			5000,
			"aborted wrap-up replacement",
		);

		assert.equal(result.error, "cancelled");
		assert.equal(result.timeoutKillFailed, true);
		assert.notEqual(result.exitCode, 0);
		assert.equal(buildCompletedSubagentResult(running, result).status, "cancelled");
	});

	void it("never files an aborted child with an unconfirmed group as a clean exit", async () => {
		const child = childWithPid();
		const controller = new AbortController();
		const running = makeRunning(child, undefined, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
			controller.signal,
			{ timeoutKillEscalationMs: 100, processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		writeSubagentExitSidecar(running.sessionFile, { type: "done", outputTokens: 42 });
		controller.abort();
		child.emit("exit", 0);
		const result: SubagentResult = await settleWithin(resultPromise, 3000, "aborted unconfirmed child");

		assert.equal(result.error, "cancelled");
		assert.notEqual(result.exitCode, 0);
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(result.outputTokens, 42, "the sidecar read at exit is kept");
		assert.equal(buildCompletedSubagentResult(running, result).status, "cancelled");
	});

	void it("reports an aborted child with a captured ping as cancelled when its group cannot be confirmed stopped", async () => {
		const child = childWithPid();
		const controller = new AbortController();
		const running = makeRunning(child, undefined, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
			controller.signal,
			{ timeoutKillEscalationMs: 100, processProbe: alwaysExists, readProcessTable: psIsMissing },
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
		const result = await settleWithin(resultPromise, 3000, "aborted pinging child");

		// A stop by the parent outranks a recorded "needs input" (ADR 0006, Terminal outcome precedence, row 1).
		assert.equal(result.ping, undefined);
		assert.equal(result.outputTokens, 42);
		assert.equal(result.contextTokens, 17);
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(result.error, "cancelled");
		assert.notEqual(result.exitCode, 0);
	});

	void it("still finishes at once when the group is proven stopped", async () => {
		const child = childWithPid();
		let exists = true;

		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: Date.now() - 2000 });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_current, signal) {
					if (signal !== "SIGTERM") return;
					exists = false;
					child.emit("exit", 143);
				},
			},
			new AbortController().signal,
			{
				processProbe: {
					platform: "linux",
					kill() {
						if (!exists) throw errorWithCode("ESRCH");

						return true;
					},
				},
				readProcessTable: psIsMissing,
			},
		);

		const startedAt = Date.now();
		const result = await settleWithin(resultPromise, 2000, "stopped group");

		assert.ok(Date.now() - startedAt < 1500, "a stopped group must not wait for the cleanup deadline");
		assert.equal(result.timeoutKillFailed, undefined);
		assert.equal(result.timedOut, "timeout");
	});

	void it("files a leader's captured exit as clean when its group is proven stopped at the cleanup deadline", async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
		const startedAt = Date.now();
		const stopsAt = startedAt + PRODUCTION_ESCALATION_MS + CONFIRMATION_MS;
		const child = childWithPid();
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: startedAt - 2000 });

		const watching = trackSettled(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess(_current, signal) {
						// The leader exits at once; its group still has members until the deadline.
						if (signal === "SIGTERM") child.emit("exit", 143);
					},
				},
				new AbortController().signal,
				{ processProbe: groupGoneAt(stopsAt), readProcessTable: psIsMissing },
			),
		);

		await advanceClock(stopsAt - startedAt - 100);
		assert.equal(watching.settledAt(), undefined, "a group that may still run keeps the verdict pending");

		await advanceClock(200);
		const result = await watching.value;

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.exitCode, 143);
		assert.equal(result.timeoutKillFailed, undefined, "a group proven stopped is not an unconfirmed stop");
	});

	void it("leaves the verdict to the next poll when the group is proven stopped before the leader reports an exit", async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
		const startedAt = Date.now();
		// The deadline falls between two one-second polls, so the poll cannot settle it first.
		const escalationMs = 5100;
		const stopsAt = startedAt + escalationMs + CONFIRMATION_MS;
		const child = childWithPid();
		const running = makeRunning(child, { timeoutSeconds: 1 }, { noSession: true, startTime: startedAt - 2000 });

		const watching = trackSettled(
			watchBackgroundSubagentWithRuntime(
				running,
				{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
				new AbortController().signal,
				{ timeoutKillEscalationMs: escalationMs, processProbe: groupGoneAt(stopsAt), readProcessTable: psIsMissing },
			),
		);

		await advanceClock(stopsAt - startedAt + 50);
		assert.equal(watching.settledAt(), undefined, "the cleanup deadline must not file a stopped group as unconfirmed");

		await advanceClock(1000);
		const result = await watching.value;

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, undefined);
	});

	void it("files a wrap-up that cannot start as a failure that keeps the original deadline", async () => {
		const [withSession, standalone] = await Promise.all([
			watchWrapUpWithoutRestartCapability(false),
			watchWrapUpWithoutRestartCapability(true),
		]);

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

	void it("stops after SIGTERM, with no SIGKILL and no failure record, once the group is gone", async () => {
		const child = childWithPid();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(child, undefined, {});
		let exists = true;

		const inspector = createProcessGroupInspector({
			processProbe: {
				platform: "linux",
				kill() {
					if (!exists) throw errorWithCode("ESRCH");

					return true;
				},
			},
			readProcessTable: psIsMissing,
		});

		await settleWithin(
			terminateBackgroundGeneration(
				running,
				{
					terminateBackgroundChildProcess(_current, signal) {
						signals.push(signal);
						exists = false;
					},
				},
				PRODUCTION_ESCALATION_MS,
				inspector,
			),
			1000,
			"group already gone",
		);

		assert.deepEqual(signals, ["SIGTERM"]);
		assert.equal(running.timeoutKillFailed, undefined);
	});

	void it("refuses to watch a child that was never launched", async () => {
		const running = makeRunning(childWithPid(), undefined, { childProcess: undefined });

		await assert.rejects(
			watchBackgroundSubagentWithRuntime(
				running,
				{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
				new AbortController().signal,
			),
			/A background watch needs a launched child process\./,
		);
	});

	void it("sends no signal on abort when the child has no pid, and still settles on its exit", async () => {
		const child = new ChildProcess();
		const kill = mock.method(child, "kill", () => true);
		const controller = new AbortController();
		const running = makeRunning(child, undefined, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
			controller.signal,
		);

		controller.abort();
		child.emit("exit", 0);

		const result = await settleWithin(resultPromise, 1000, "pid-less abort");

		assert.equal(kill.mock.callCount(), 0, "there is no process to signal without a pid");
		assert.equal(result.timeoutKillFailed, undefined);
	});
});
