import { ChildProcess } from "node:child_process";
import { constants } from "node:os";
import { mock } from "node:test";
import { terminateBackgroundGeneration } from "../../src/runtime/background-shutdown.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import {
	createProcessGroupInspector,
	type ProcessProbe,
	type ProcessTableReader,
} from "../../src/runtime/process-group-liveness.ts";
import { terminateBackgroundChildProcess } from "../../src/runtime/shutdown.ts";
import { TIMEOUT_KILL_CONFIRM_MS } from "../../src/runtime/timeout-budget.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

/**
 * A pid no real process can have: the runtime's own `process.kill(-pid)` throws
 * ESRCH for it, which is the branch that falls back to `ChildProcess.kill`.
 */
const UNREACHABLE_PID = 42_424_242;

const POLL_MS = 1000;

const ESCALATION_MS = 700;

const dirs: string[] = [];

const alwaysExists: ProcessProbe = { platform: "linux", kill: () => true };

const psIsMissing: ProcessTableReader = () => Promise.reject(Object.assign(new Error("ENOENT"), { code: "ENOENT" }));

/** A group the kernel reports as existing until the fake clock reaches `stopsAt`. */
function groupGoneAt(stopsAt: number): ProcessProbe {
	return {
		platform: "linux",
		kill() {
			if (Date.now() >= stopsAt) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });

			return true;
		},
	};
}

/** A group that is gone until `reusedAt`, then exists again: the kernel handed its id to an unrelated new group. */
function groupIdReusedAt(reusedAt: number): ProcessProbe {
	return {
		platform: "linux",
		kill() {
			if (Date.now() < reusedAt) throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });

			return true;
		},
	};
}

/**
 * A real `ChildProcess` whose `kill` reports what Node reports when the operating
 * system refuses the signal with EPERM, as for a child that switched credentials:
 * `ChildProcess.kill` emits `error` synchronously from inside the call, before it
 * returns false (lib/internal/child_process.js, the "Other error, almost certainly
 * EPERM" branch). Only the kill boundary is replaced.
 */
function childDeniedSignals() {
	const child = new ChildProcess();
	const attempts: Array<NodeJS.Signals | number | undefined> = [];
	Object.defineProperty(child, "pid", { value: UNREACHABLE_PID });

	mock.method(child, "kill", (signal?: NodeJS.Signals | number) => {
		attempts.push(signal);
		child.emit(
			"error",
			Object.assign(new Error("kill EPERM"), { code: "EPERM", errno: -constants.errno.EPERM, syscall: "kill" }),
		);

		return false;
	});

	return { child, attempts };
}

function makeRunning(child: ChildProcess, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	const dir = createTestDir();
	dirs.push(dir);

	return {
		id: "kill-error-child",
		name: "kill-error-child",
		task: "Resist the signal",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		noSession: true,
		startTime: Date.now(),
		sessionFile: createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]),
		childProcess: child,
		...overrides,
	};
}

/** Advances the fake clock in small steps so timers and the promise callbacks they release interleave. */
async function advanceClock(ms: number): Promise<void> {
	for (let elapsed = 0; elapsed < ms; elapsed += 25) {
		mock.timers.tick(25);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function enableFakeClock(): number {
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });

	return Date.now();
}

/** The watch settles at the latest this long after termination begins: the escalation grace plus the confirmation window. */
const CLEANUP_DEADLINE_MS = ESCALATION_MS + TIMEOUT_KILL_CONFIRM_MS;

interface DeniedWatch {
	child: ChildProcess;
	attempts: Array<NodeJS.Signals | number | undefined>;
	running: RunningSubagent;
	controller: AbortController;
	restarts: () => number;
	settled: () => boolean;
	result: () => Promise<SubagentResult>;
}

/** Watches a child whose signals the operating system refuses; `restartForTimeoutWrapUp` only counts. */
function watchDeniedChild(
	overrides: Partial<RunningSubagent>,
	probe: ProcessProbe,
	readProcessTable: ProcessTableReader = psIsMissing,
): DeniedWatch {
	const { child, attempts } = childDeniedSignals();
	const controller = new AbortController();
	const running = makeRunning(child, overrides);
	let restarts = 0;
	let settled = false;

	const watching = watchBackgroundSubagentWithRuntime(
		running,
		{
			cleanupNoSessionSessionFile() {},
			terminateBackgroundChildProcess,
			// A replacement beside a group that may still run is the failure under test, so it throws instead of launching.
			restartForTimeoutWrapUp() {
				restarts += 1;

				return Promise.reject(new Error("a replacement was started beside a live group"));
			},
		},
		controller.signal,
		{ timeoutKillEscalationMs: ESCALATION_MS, processProbe: probe, readProcessTable },
	).then((result) => {
		settled = true;

		return result;
	});

	return {
		child,
		attempts,
		running,
		controller,
		restarts: () => restarts,
		settled: () => settled,
		result: () => watching,
	};
}

/** Past the cleanup deadline of a termination that began at the last poll or abort, plus one poll for slack. */
const PAST_CLEANUP_DEADLINE_MS = CLEANUP_DEADLINE_MS + POLL_MS;

function assertSupervisionEnded(watch: DeniedWatch): void {
	assert.equal(watch.child.listenerCount("error"), 0, "a settled watch left an error listener on the child");
	assert.equal(watch.child.listenerCount("exit"), 0, "a settled watch left an exit listener on the child");
	assert.equal(watch.running.timeoutKillTimer, undefined);
}

void describe("background watch when the operating system denies the kill signal", () => {
	afterEach(() => {
		mock.timers.reset();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("settles on a denied abort signal once the group is gone, and arms nothing that acts afterwards", async () => {
		const startedAt = enableFakeClock();
		// The leader exited on its own just before the signal, so the denied signal finds the group gone.
		const watch = watchDeniedChild({}, groupGoneAt(startedAt));

		// The error event fires inside this synchronous call, before the abort handler arms its timers.
		watch.controller.abort();
		const result = await watch.result();

		// Not a failed start: the parent's stop decides the verdict (ADR 0006, Terminal outcome precedence, row 1).
		assert.equal(result.error, "cancelled", "a denied signal is not a failed start");
		assert.equal(result.timeoutKillFailed, undefined);

		// Past the escalation grace and the confirmation window of the timers armed after the settlement.
		await advanceClock(PAST_CLEANUP_DEADLINE_MS);

		assert.deepEqual(watch.attempts, ["SIGTERM"], "a settled watch signalled the child again");
		assert.equal(watch.running.timeoutKillFailed, undefined, "a settled watch recorded a failed kill afterwards");
		assertSupervisionEnded(watch);
	});

	void it("never signals or condemns a group whose id was reused after the watch settled on a denied signal", async () => {
		const startedAt = enableFakeClock();
		// The old group is gone when the signal is denied; the id then belongs to an unrelated group.
		const watch = watchDeniedChild({}, groupIdReusedAt(startedAt + 100));

		watch.controller.abort();
		await watch.result();

		await advanceClock(PAST_CLEANUP_DEADLINE_MS);

		assert.deepEqual(watch.attempts, ["SIGTERM"], "a settled watch signalled a group that is not its own");
		assert.equal(watch.running.timeoutKillFailed, undefined, "a settled watch condemned a group that is not its own");
	});

	void it("keeps the first verdict when a denied timeout signal finds the group gone and the same poll sees it again", async () => {
		const startedAt = enableFakeClock();

		const watch = watchDeniedChild(
			{ timeoutBudget: { timeoutSeconds: 1 }, startTime: startedAt },
			groupGoneAt(startedAt + POLL_MS),
		);

		await advanceClock(POLL_MS + 100);
		const result = await watch.result();

		assert.equal(result.timedOut, "timeout", "the denied signal replaced the timeout verdict");
		assert.equal(result.error, undefined);
		assert.equal(result.timeoutKillFailed, undefined);
		assert.deepEqual(watch.attempts, ["SIGTERM"]);

		await advanceClock(PAST_CLEANUP_DEADLINE_MS);
		assert.deepEqual(watch.attempts, ["SIGTERM"], "a settled watch signalled the child again");
		assertSupervisionEnded(watch);
	});

	void describe("a group that stays live after both signals are denied", () => {
		void it("fails the hard timeout without a replacement after SIGKILL is also denied", async () => {
			const startedAt = enableFakeClock();
			const watch = watchDeniedChild({ timeoutBudget: { timeoutSeconds: 1 }, startTime: startedAt }, alwaysExists);

			await advanceClock(POLL_MS + 100);
			assert.equal(
				watch.settled(),
				false,
				"a denied SIGTERM is not an exit, so the group is not yet confirmed stopped",
			);
			assert.deepEqual(watch.attempts, ["SIGTERM"]);

			await advanceClock(CLEANUP_DEADLINE_MS);
			assert.equal(watch.settled(), true, "the watch must give a verdict by the cleanup deadline");
			const result = await watch.result();

			assert.deepEqual(watch.attempts, ["SIGTERM", "SIGKILL"], "the force kill must follow the denied SIGTERM");
			assert.equal(result.timedOut, "timeout");
			assert.equal(result.timeoutKillFailed, true);
			assert.equal(watch.restarts(), 0);
			assertSupervisionEnded(watch);
		});

		void it("fails the soft wrap-up without starting a replacement beside the live group", async () => {
			const startedAt = enableFakeClock();

			const watch = watchDeniedChild(
				{ timeoutBudget: { timeoutSeconds: 10 }, timeoutWarnThreshold: 10, startTime: startedAt },
				alwaysExists,
			);

			await advanceClock(POLL_MS + 100);
			assert.equal(watch.restarts(), 0, "a replacement started after only a denied SIGTERM");
			assert.equal(watch.settled(), false);

			await advanceClock(CLEANUP_DEADLINE_MS);
			assert.equal(watch.settled(), true, "the watch must give a verdict by the cleanup deadline");
			const result = await watch.result();

			assert.deepEqual(watch.attempts, ["SIGTERM", "SIGKILL"]);
			assert.equal(watch.restarts(), 0);
			assert.equal(result.exitCode, 1);
			assert.equal(result.timeoutKillFailed, true);
			assert.match(result.error ?? "", /could not be confirmed stopped/);
			assertSupervisionEnded(watch);
		});

		void it("reports an unconfirmed cancellation after an abort whose signals are denied", async () => {
			enableFakeClock();
			const watch = watchDeniedChild({}, alwaysExists);

			watch.controller.abort();
			await advanceClock(POLL_MS);
			assert.equal(
				watch.settled(),
				false,
				"a denied SIGTERM is not an exit, so the group is not yet confirmed stopped",
			);

			await advanceClock(CLEANUP_DEADLINE_MS);
			assert.equal(watch.settled(), true, "the watch must give a verdict by the cleanup deadline");
			const result = await watch.result();

			assert.deepEqual(watch.attempts, ["SIGTERM", "SIGKILL"]);
			assert.equal(result.error, "cancelled");
			assert.equal(result.timeoutKillFailed, true);
			assert.equal(result.summary, "Subagent cancelled, but its process group could not be confirmed stopped.");
			assertSupervisionEnded(watch);
		});
	});

	void it("ends a generation whose child could not be spawned, with no group to supervise", async () => {
		enableFakeClock();
		const child = new ChildProcess();
		const running = makeRunning(child);
		let restarts = 0;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess,
				restartForTimeoutWrapUp() {
					restarts += 1;

					return Promise.resolve();
				},
			},
			new AbortController().signal,
			{ timeoutKillEscalationMs: ESCALATION_MS, processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		child.emit("error", Object.assign(new Error("spawn pi ENOENT"), { code: "ENOENT", syscall: "spawn pi" }));
		const result = await watching;

		assert.equal(result.summary, "Background agent failed to start: spawn pi ENOENT");
		assert.equal(result.exitCode, 1);
		assert.equal(restarts, 0);
		assert.equal(child.listenerCount("error"), 0);
	});
});

/** Stops a replacement generation that no watcher is attached to, as while its startup is being cancelled. */
function stopReplacement(child: ChildProcess, probe: ProcessProbe) {
	const running = makeRunning(child);
	let settled = false;

	const stopping = terminateBackgroundGeneration(
		running,
		{ terminateBackgroundChildProcess },
		ESCALATION_MS,
		createProcessGroupInspector({ processProbe: probe, readProcessTable: psIsMissing }),
	).finally(() => {
		settled = true;
	});

	return { running, stopping, settled: () => settled };
}

void describe("replacement shutdown when the operating system denies the kill signal", () => {
	afterEach(() => {
		mock.timers.reset();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("escalates after a denied SIGTERM and records an unconfirmed stop at the cleanup deadline", async () => {
		enableFakeClock();
		const { child, attempts } = childDeniedSignals();
		const stop = stopReplacement(child, alwaysExists);

		await advanceClock(ESCALATION_MS - 100);
		assert.equal(stop.settled(), false, "a denied SIGTERM is not a stopped group");
		assert.deepEqual(attempts, ["SIGTERM"]);

		await advanceClock(CLEANUP_DEADLINE_MS - ESCALATION_MS + 100);
		assert.equal(stop.settled(), true, "the verdict is due at the cleanup deadline");
		await stop.stopping;

		assert.deepEqual(attempts, ["SIGTERM", "SIGKILL"]);
		assert.equal(stop.running.timeoutKillFailed, true);
		assert.equal(child.listenerCount("error"), 0, "the helper left its error listener on the child");
	});

	void it("stops after the denied SIGTERM, with no SIGKILL and no failure record, once the group is gone", async () => {
		const startedAt = enableFakeClock();
		const { child, attempts } = childDeniedSignals();
		const stop = stopReplacement(child, groupGoneAt(startedAt));

		await advanceClock(POLL_MS);
		await stop.stopping;

		await advanceClock(PAST_CLEANUP_DEADLINE_MS);
		assert.deepEqual(attempts, ["SIGTERM"]);
		assert.equal(stop.running.timeoutKillFailed, undefined);
		assert.equal(child.listenerCount("error"), 0);
	});

	void it("signals nothing and leaves no listener for a child without a pid", async () => {
		enableFakeClock();
		const child = new ChildProcess();
		const kill = mock.method(child, "kill", () => true);
		const stop = stopReplacement(child, alwaysExists);

		await stop.stopping;

		assert.equal(kill.mock.callCount(), 0);
		assert.equal(stop.running.timeoutKillFailed, undefined);
		assert.equal(child.listenerCount("error"), 0);
	});

	void it("keeps a listener its caller attached, and still hears the errors", async () => {
		enableFakeClock();
		const { child } = childDeniedSignals();
		const heard: Error[] = [];
		const callerListener = (error: Error) => heard.push(error);
		child.on("error", callerListener);
		const stop = stopReplacement(child, alwaysExists);

		await advanceClock(CLEANUP_DEADLINE_MS + 100);
		await stop.stopping;

		assert.equal(heard.length, 2, "the caller's listener must still see the denied SIGTERM and SIGKILL");
		assert.deepEqual(child.listeners("error"), [callerListener]);
		assert.equal(stop.running.timeoutKillFailed, true);
	});

	void it("fails with an error that is not a refused signal instead of hiding it", async () => {
		enableFakeClock();
		const { child } = childDeniedSignals();
		const stop = stopReplacement(child, alwaysExists);
		const failure = assert.rejects(stop.stopping, /channel closed/);

		child.emit("error", Object.assign(new Error("channel closed"), { code: "ERR_IPC_CHANNEL_CLOSED" }));
		await advanceClock(POLL_MS);
		await failure;

		assert.equal(child.listenerCount("error"), 0);
	});

	void it("carries the unconfirmed stop into the cancellation of a wrap-up whose replacement refuses both signals", async () => {
		enableFakeClock();
		const first = new ChildProcess();
		const { child: replacement, attempts } = childDeniedSignals();
		const controller = new AbortController();

		const running = makeRunning(first, {
			timeoutBudget: { timeoutSeconds: 4 },
			timeoutWarnThreshold: 25,
			abortController: controller,
		});

		let restarts = 0;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(current, signal) {
					if (current.childProcess === first) first.emit("exit", 0);
					else terminateBackgroundChildProcess(current, signal);
				},
				restartForTimeoutWrapUp(current) {
					restarts += 1;
					current.childProcess = replacement;
					// The parent cancels while the replacement is still starting.
					controller.abort();

					return Promise.resolve();
				},
			},
			controller.signal,
			{ timeoutKillEscalationMs: ESCALATION_MS, processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		await advanceClock(POLL_MS + CLEANUP_DEADLINE_MS + 200);
		const result = await watching;

		assert.equal(result.error, "cancelled");
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(restarts, 1, "a second replacement was started");
		assert.deepEqual(attempts, ["SIGTERM", "SIGKILL"]);
		assert.equal(replacement.listenerCount("error"), 0);
	});

	void it("carries the unconfirmed stop into the hard-timeout result of a wrap-up whose replacement refuses both signals", async () => {
		enableFakeClock();
		const first = new ChildProcess();
		const { child: replacement, attempts } = childDeniedSignals();
		const running = makeRunning(first, { timeoutBudget: { timeoutSeconds: 4 }, timeoutWarnThreshold: 25 });
		let restarts = 0;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(current, signal) {
					if (current.childProcess === first) first.emit("exit", 0);
					else terminateBackgroundChildProcess(current, signal);
				},
				// The replacement is still starting when the original hard deadline arrives.
				restartForTimeoutWrapUp(current, restartSignal) {
					restarts += 1;
					current.childProcess = replacement;

					return new Promise((resolve) => restartSignal.addEventListener("abort", () => resolve(), { once: true }));
				},
			},
			new AbortController().signal,
			{ timeoutKillEscalationMs: ESCALATION_MS, processProbe: alwaysExists, readProcessTable: psIsMissing },
		);

		await advanceClock(4 * POLL_MS + CLEANUP_DEADLINE_MS + 200);
		const result = await watching;

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(restarts, 1, "a second replacement was started");
		assert.deepEqual(attempts, ["SIGTERM", "SIGKILL"]);
		assert.equal(replacement.listenerCount("error"), 0);
	});
});
