import { existsSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { createDeadlineClock } from "../../src/child-run/watch/deadline-clock.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { followLauncher, forgetLauncherLink, openLauncherLink } from "../../src/process/launcher-link.ts";
import { STOP_ESCALATION_MS } from "../../src/process/process-group-stop.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import type { TestContext } from "node:test";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createDeferred,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../support/index.ts";
import { mockWatchClock } from "../support/watch-clock.ts";

const dirs: string[] = [];

function advance(t: TestContext, ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 1) t.mock.timers.tick(1);
}

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [
		{ type: "session", id: "sess", version: 3 },
		{
			type: "message",
			id: "a1",
			message: { role: "assistant", content: [{ type: "text", text: "Halfway through the sweep." }] },
		},
	]);
}

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
		id: "pane-child",
		name: "pane-child",
		task: "Sweep the repo",
		mode: "interactive",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		surface: "pi-subagents-nonexistent-surface",
		...overrides,
	};

	return runningSubagent;
}

function launcherReaches(token: string, kind: "linked" | "gone") {
	return new Promise<void>((resolve) => {
		const follow = followLauncher(token, (state) => {
			if (state.kind !== kind) return;
			follow?.stop();
			resolve();
		});
	});
}

async function watchLinkedPane(t: TestContext) {
	const sessionFile = makeSession();
	const doneSentinelFile = `${sessionFile}.done.txt`;
	const link = openLauncherLink(doneSentinelFile);
	assert.ok(link, "the parent opens a launcher link");
	const linked = launcherReaches(doneSentinelFile, "linked");
	const launcher = connect(link.socketPath);
	launcher.write(`${doneSentinelFile}\n`);
	await linked;
	t.after(() => {
		launcher.destroy();
		forgetLauncherLink(doneSentinelFile);
	});

	const clock = mockWatchClock(t);
	const abortController = new AbortController();
	const closed = createDeferred<void>();

	const watching = watchSubagentWithRuntime(
		makeRunning(sessionFile, { doneSentinelFile, abortController, timeoutBudget: { timeoutSeconds: 1 } }),
		{
			async closeRunningSurface(running) {
				running.surface = undefined;
				closed.resolve();
			},
		},
		abortController.signal,
	);

	await clock.settle(closed.promise, 2000, "the close at the limit");

	return {
		clock,
		watching,
		reportExit: async (status: number) => {
			const gone = launcherReaches(doneSentinelFile, "gone");
			launcher.end(`exit ${status}\n`);
			await gone;
		},
	};
}

void describe("interactive watcher timeout outcome", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("reports the spent budget rather than a surface error", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
			timeoutExpiry: { kind: "timeout", seconds: 1 },
		});

		let closed = 0;

		const result = await watchSubagentWithRuntime(
			running,
			{
				async closeRunningSurface() {
					closed += 1;
				},
			},
			new AbortController().signal,
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, 1);
		assert.ok(closed > 0, "the pane must be closed");
		assert.doesNotMatch(result.summary, /Failed to read subagent surface/);
		assert.match(result.summary, /Halfway through the sweep\./);
		assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
			kind: "timeout",
			blocksResume: false,
			budget: { timeoutSeconds: 1 },
		});
	});

	void it("lets a child that reported its own done keep its clean exit when the deadline crosses late", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
			startTime: Date.now() - 5_000,
		});

		let ticks = 0;

		const result = await clock.settle(
			watchSubagentWithRuntime(
				running,
				{
					async closeRunningSurface() {},
					waitForExit: async (_surface, _signal, options) => {
						ticks += 1;
						options.onTick?.(1);

						return { reason: "sentinel", exitCode: 0 };
					},
				},
				new AbortController().signal,
			),
			5_000,
			"clean exit after the child's own done",
		);

		assert.equal(ticks, 1, "the watcher tick must have run");
		assert.equal(
			running.timeoutExpiry,
			undefined,
			"the crossed deadline must not be recorded over a self-reported done",
		);
		assert.equal(result.timedOut, undefined);
		assert.equal(result.exitCode, 0);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("reports the spent idle budget and the agent's resume block", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { idleTimeoutSeconds: 5 },
			timeoutExpiry: { kind: "idle-timeout", seconds: 5 },
			timeoutBlocksResume: true,
		});

		const result = await watchSubagentWithRuntime(
			running,
			{
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		assert.equal(result.timedOut, "idle-timeout");
		assert.equal(result.timeoutBlocksResume, true);
		assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
			kind: "idle-timeout",
			blocksResume: true,
			budget: { idleTimeoutSeconds: 5 },
		});
	});

	void it("reports the kill even though the closing pane publishes a done sidecar", async () => {
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
			timeoutExpiry: { kind: "timeout", seconds: 1 },
		});

		const result = await watchSubagentWithRuntime(
			running,
			{
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		assert.equal(result.timedOut, "timeout");
		assert.notEqual(result.exitCode, 0);
		assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
			kind: "timeout",
			blocksResume: false,
			budget: { timeoutSeconds: 1 },
		});
	});

	void it("lets a pane child that asked for help keep its ping", async () => {
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "ping", name: "pane-child", message: "stuck" });

		const running = makeRunning(sessionFile, {
			timeoutBudget: { idleTimeoutSeconds: 1 },
			timeoutExpiry: { kind: "idle-timeout", seconds: 1 },
		});

		const result = await watchSubagentWithRuntime(
			running,
			{
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		assert.equal(result.timedOut, undefined);
		assert.equal(result.ping?.message, "stuck");
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("still reports a plain surface failure as an error when no budget was spent", async () => {
		const sessionFile = makeSession();
		const running = makeRunning(sessionFile);

		const result = await watchSubagentWithRuntime(
			running,
			{
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		assert.equal(result.timedOut, undefined);
		assert.match(result.summary, /Subagent error/);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("neither reports an expiry nor rearms the deadline clock after the child completed its own outcome", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const armed = t.mock.method(globalThis, "setTimeout");

		const expirations: string[] = [];

		const clock = createDeadlineClock(running, (expired) => {
			expirations.push(expired.kind);
		});

		advance(t, 80);
		clock.dispose();
		const armedTimers = armed.mock.callCount();
		armed.mock.restore();

		assert.deepEqual(expirations, []);
		assert.ok(
			armedTimers <= 3,
			`a sidecar-suppressed expiry must not rearm the deadline clock (${armedTimers} timers armed in 80ms)`,
		);
	});

	void it("reports the hard expiry once when the deadline crosses without a sidecar", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const expirations: Array<{ kind: string; seconds?: number }> = [];
		const armed = t.mock.method(globalThis, "setTimeout");

		const clock = createDeadlineClock(running, (e) => {
			expirations.push({ kind: e.kind, seconds: e.seconds });
		});

		advance(t, 50);
		clock.dispose();
		const armedTimers = armed.mock.callCount();
		armed.mock.restore();

		assert.deepEqual(expirations, [{ kind: "timeout", seconds: 1 }]);
		assert.equal(running.timeoutExpiry && running.timeoutExpiry.kind, "timeout");
		assert.ok(armedTimers <= 3, `a spent budget must not rearm itself (${armedTimers} timers armed in 50ms)`);
	});

	void it("reports no expiry to a settled watch, from its timer or from a late tick, after dispose", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 0.05 },
		});

		const expirations: unknown[] = [];

		const clock = createDeadlineClock(running, () => {
			expirations.push("expire");
		});

		clock.dispose();
		advance(t, 120);
		clock.tick();

		assert.deepEqual(expirations, []);
	});

	void it("does not report an expiry while the hard budget is unspent", () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 60 },
		});

		const expirations: unknown[] = [];

		const clock = createDeadlineClock(running, () => {
			expirations.push("expire");
		});

		clock.tick();
		clock.dispose();

		assert.deepEqual(expirations, []);
	});

	void it("records no progress of a pane child without an idle budget", () => {
		const dir = createTestDir();
		dirs.push(dir);
		const sessionFile = createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
		const running = makeRunning(sessionFile, { timeoutBudget: { timeoutSeconds: 60 } });

		const clock = createDeadlineClock(running, () => {});

		clock.tick();
		writeSubagentProgressSidecar(sessionFile, "52:1");
		clock.tick();
		clock.dispose();

		assert.equal(running.lastProgressAt, undefined, "only an idle budget makes the clock look for progress");
	});

	void it("counts a changed stamp as a sign of life of a no-session child without a transcript", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		assert.equal(existsSync(sessionFile), false);
		const running = makeRunning(sessionFile, { noSession: true, timeoutBudget: { idleTimeoutSeconds: 60 } });

		const clock = createDeadlineClock(running, () => {});

		clock.tick();
		const before = running.lastProgressAt;
		clock.tick();
		assert.equal(running.lastProgressAt, before, "no stamp, no progress");

		writeSubagentProgressSidecar(sessionFile, "52:1");
		clock.tick();
		clock.dispose();

		assert.notEqual(running.lastProgressAt, before, "a completed nested call restarts the idle clock");
	});

	void it("records the kill failure and aborts when the pane refuses to close", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
		});

		let aborted = false;
		running.abortController = new AbortController();
		running.abortController.signal.addEventListener("abort", () => {
			aborted = true;
		});

		const result = await clock.settle(
			watchSubagentWithRuntime(
				running,
				{
					async closeRunningSurface() {
						throw new Error("pane refuses to die");
					},
					async waitForExit(_surface, signal) {
						await new Promise<void>((resolve, reject) => {
							const timer = setTimeout(resolve, 5000);
							timer.unref?.();
							signal.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									reject(new Error("Aborted"));
								},
								{ once: true },
							);
						});

						return { reason: "done", exitCode: 0 };
					},
				},
				new AbortController().signal,
			),
			6000,
			"unclosable pane close retries",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
		assert.equal(aborted, true, "an unclosable pane must abort the wait so the poll cannot outlive it");
	});

	void it("reports an unconfirmed stop when the launcher of a pane closed at its limit never reports an end", async (t) => {
		const { clock, watching } = await watchLinkedPane(t);

		const result = await clock.settle(watching, 2 * STOP_ESCALATION_MS, "the watch of a silent launcher");

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true);
		assert.match(result.summary, /Halfway through the sweep\./);
	});

	void it("reports a confirmed stop when the launcher had to kill the frozen child of a closed pane", async (t) => {
		const { clock, watching, reportExit } = await watchLinkedPane(t);

		await clock.advance(STOP_ESCALATION_MS);
		await reportExit(137);

		const result = await clock.settle(watching, 1000, "the watch of an ended launcher");

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.exitCode, 137);
		assert.equal(result.timeoutKillFailed, undefined);
	});

	void it("retries a pane close that failed once, and then reports a confirmed stop", async (t) => {
		const clock = mockWatchClock(t);
		const running = makeRunning(makeSession(), { timeoutBudget: { timeoutSeconds: 2 } });
		const paneClosed = createDeferred<void>();
		let closes = 0;

		const result = await clock.settle(
			watchSubagentWithRuntime(
				running,
				{
					async closeRunningSurface() {
						closes += 1;

						if (closes === 1) throw new Error("transient close failure");
						paneClosed.resolve();
					},
					async waitForExit() {
						await paneClosed.promise;

						return { reason: "sentinel", exitCode: 143 };
					},
				},
				new AbortController().signal,
			),
			3000,
			"the retried close",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, undefined);
	});
});
