import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createDeadlineClock } from "../../src/child-run/watch/deadline-clock.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { stopRunningSubagentWithDeps } from "../../src/child-run/running-registry.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import type { TestContext } from "node:test";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

const dirs: string[] = [];

function settleWithin<T>(promise: Promise<T>, ms: number, label: string) {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`watcher did not settle within ${ms}ms: ${label}`)), ms);
			timer.unref?.();
		}),
	]);
}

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
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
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

	void it("lets a child that reported its own done keep its clean exit when the deadline crosses late", async () => {
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
			startTime: Date.now() - 5_000,
		});

		let ticks = 0;

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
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
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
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
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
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
			timeoutBudget: { timeoutSeconds: 1 },
			timeoutExpiry: { kind: "timeout", seconds: 1 },
		});

		const result = await watchSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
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
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {},
			},
			new AbortController().signal,
		);

		assert.equal(result.timedOut, undefined);
		assert.match(result.summary, /Subagent error/);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("closes a blocked pane at the warning threshold and continues the same session for wrap-up", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 2 },
			timeoutWarnThreshold: 50,
		});

		let generation = 0;
		let restarts = 0;
		let releaseFirstPoll: (() => void) | undefined;
		let firstSurfaceClosed = false;

		const result = await watchSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				async closeRunningSurface() {
					firstSurfaceClosed = true;
					releaseFirstPoll?.();
				},
				async restartForTimeoutWrapUp(current: RunningSubagent) {
					restarts += 1;
					current.surface = "wrap-up-surface";

					const entries = [
						{
							type: "message",
							id: "wrap-up-final",
							message: {
								role: "assistant",
								content: [{ type: "text", text: "Pane wrap-up report." }],
							},
						},
					];

					for (const entry of entries) appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`);
				},
				async waitForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
					generation += 1;

					if (generation === 1) {
						if (!firstSurfaceClosed) {
							const closed = new Promise<void>((resolve) => {
								releaseFirstPoll = resolve;
							});

							options.onTick?.(0);
							await closed;
						}

						return { reason: "sentinel", exitCode: 0 };
					}

					return { reason: "done", exitCode: 0 };
				},
			},
			new AbortController().signal,
		);

		assert.equal(restarts, 1);
		assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 2, threshold: 50 });
		assert.equal(result.timedOut, undefined);
		assert.match(result.summary, /Pane wrap-up report/);
		assert.ok(result.elapsed < 2, "the pane continuation must keep the original deadline");
	});

	void it("fails the watch when the wrap-up restart is unavailable", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutWrapUp: { kind: "timeout", seconds: 2, threshold: 50 },
		});

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface() {},
					waitForExit: async () => ({ reason: "sentinel", exitCode: 0 }),
				},
				new AbortController().signal,
			),
			5_000,
			"wrap-up restart unavailable failure",
		);

		assert.equal(result.exitCode, 1);
		assert.equal(result.error, "Timeout wrap-up restart is unavailable.");
		assert.match(result.summary, /wrap-up continuation failed to start/);
	});

	void it("honors a short pane soft deadline before the hard timeout", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 1 },
			timeoutWarnThreshold: 50,
		});

		let generation = 0;
		let releaseFirstPoll: (() => void) | undefined;
		let firstSurfaceClosed = false;

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface() {
						firstSurfaceClosed = true;
						releaseFirstPoll?.();
					},
					async restartForTimeoutWrapUp(current: RunningSubagent) {
						current.surface = "short-wrap-up-surface";
						appendFileSync(
							sessionFile,
							`${JSON.stringify({
								type: "message",
								id: "short-pane-report",
								message: { role: "assistant", content: [{ type: "text", text: "Short pane report." }] },
							})}\n`,
						);
					},
					async waitForExit() {
						generation += 1;

						if (generation === 1) {
							if (!firstSurfaceClosed) {
								await new Promise<void>((resolve) => {
									releaseFirstPoll = resolve;
								});
							}

							return { reason: "sentinel", exitCode: 0 };
						}

						return { reason: "done", exitCode: 0 };
					},
				},
				new AbortController().signal,
			),
			2500,
			"short interactive timeout wrap-up",
		);

		assert.equal(result.timedOut, undefined);
		assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 1, threshold: 50 });
	});

	void it("does not rearm the deadline clock after the child completed its own outcome", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const armed = t.mock.method(globalThis, "setTimeout");

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		advance(t, 80);
		clock.dispose();
		const armedTimers = armed.mock.callCount();
		armed.mock.restore();

		assert.ok(
			armedTimers <= 3,
			`a sidecar-suppressed expiry must not rearm the deadline clock (${armedTimers} timers armed in 80ms)`,
		);
	});

	void it("does not report an expiry the exit sidecar already owns", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const expirations: Array<{ kind: string; seconds?: number }> = [];

		const clock = createDeadlineClock(
			running,
			(e) => {
				expirations.push({ kind: e.kind, seconds: e.seconds });
			},
			() => {},
		);

		advance(t, 50);
		clock.dispose();

		assert.deepEqual(expirations, []);
	});

	void it("reports the hard expiry once when the deadline crosses without a sidecar", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const expirations: Array<{ kind: string; seconds?: number }> = [];
		const wrapUps: unknown[] = [];
		const armed = t.mock.method(globalThis, "setTimeout");

		const clock = createDeadlineClock(
			running,
			(e) => {
				expirations.push({ kind: e.kind, seconds: e.seconds });
			},
			(w) => {
				wrapUps.push(w);
			},
		);

		advance(t, 50);
		clock.dispose();
		const armedTimers = armed.mock.callCount();
		armed.mock.restore();

		assert.deepEqual(expirations, [{ kind: "timeout", seconds: 1 }]);
		assert.deepEqual(wrapUps, []);
		assert.equal(running.timeoutExpiry && running.timeoutExpiry.kind, "timeout");
		assert.ok(armedTimers <= 3, `a spent budget must not rearm itself (${armedTimers} timers armed in 50ms)`);
	});

	void it("does not fire a tick into a settled watch after dispose", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 0.05 },
		});

		const expirations: unknown[] = [];

		const clock = createDeadlineClock(
			running,
			() => {
				expirations.push("expire");
			},
			() => {},
		);

		clock.dispose();
		advance(t, 120);

		assert.deepEqual(expirations, []);
	});

	void it("does not report an expiry while the hard budget is unspent", () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 60 },
		});

		const expirations: unknown[] = [];

		const clock = createDeadlineClock(
			running,
			() => {
				expirations.push("expire");
			},
			() => {},
		);

		clock.tick();
		clock.dispose();

		assert.deepEqual(expirations, []);
	});

	void it("counts child output written before the clock's first deadline", () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { idleTimeoutSeconds: 60 },
			startTime: Date.now() - 5000,
		});

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		const writtenAt = running.startTime + 1000;
		appendFileSync(
			sessionFile,
			`${JSON.stringify({ type: "message", id: "a2", timestamp: new Date(writtenAt).toISOString(), message: { role: "assistant", content: [] } })}\n`,
		);
		clock.tick();
		clock.dispose();

		assert.equal(running.lastProgressAt, writtenAt);
	});

	void it("reads no transcript or progress record for a pane child without an idle budget", () => {
		const dir = createTestDir();
		dirs.push(dir);
		const sessionFile = createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
		const running = makeRunning(sessionFile, { timeoutBudget: { timeoutSeconds: 60 } });

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		clock.tick();
		clock.dispose();

		assert.equal(running.progressStamp, undefined, "the progress record was never read");
	});

	void it("does not count runtime-written session traffic as child progress", () => {
		const dir = createTestDir();
		dirs.push(dir);

		const sessionFile = createSessionFile(dir, [
			{ type: "session", id: "sess", version: 3 },
			{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "prompt" }] } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "work" }] } },
		]);

		const running = makeRunning(sessionFile, { timeoutBudget: { timeoutSeconds: 60, idleTimeoutSeconds: 60 } });

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		clock.tick();
		const before = running.lastProgressAt;
		appendFileSync(
			sessionFile,
			`${JSON.stringify({ type: "message", id: "u2", message: { role: "user", content: [{ type: "text", text: "runtime wrote this" }] } })}\n`,
		);
		clock.tick();

		assert.equal(running.lastProgressAt, before);

		appendFileSync(
			sessionFile,
			`${JSON.stringify({ type: "message", id: "a2", message: { role: "assistant", content: [{ type: "text", text: "child output" }] } })}\n`,
		);
		clock.tick();
		clock.dispose();

		assert.notEqual(running.lastProgressAt, before);
	});

	void it("observes nested progress when a no-session child has no transcript file", () => {
		const dir = createTestDir();
		dirs.push(dir);

		const sessionFile = join(dir, "child.jsonl");

		const running = makeRunning(sessionFile, {
			noSession: true,
			timeoutBudget: { idleTimeoutSeconds: 60 },
		});

		assert.equal(existsSync(sessionFile), false, "an ephemeral standalone child has no JSONL transcript");

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		clock.tick();
		const before = running.lastProgressAt;

		writeSubagentProgressSidecar(sessionFile, "52:1");
		clock.tick();
		clock.dispose();

		assert.notEqual(running.lastProgressAt, before, "the sidecar restarts idle time without JSONL");
	});

	void it("counts a nested-tool stamp change as child progress", () => {
		const sessionFile = makeSession();
		const running = makeRunning(sessionFile, { timeoutBudget: { idleTimeoutSeconds: 60 } });

		const clock = createDeadlineClock(
			running,
			() => {},
			() => {},
		);

		clock.tick();
		const before = running.lastProgressAt;
		clock.tick();
		assert.equal(running.lastProgressAt, before, "no stamp, no progress");

		writeSubagentProgressSidecar(sessionFile, "52:1");
		clock.tick();
		clock.dispose();

		assert.notEqual(running.lastProgressAt, before, "a completed nested call restarts the idle clock");
	});

	void it("records the kill failure and aborts when the pane refuses to close", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
		});

		let aborted = false;
		running.abortController = new AbortController();
		running.abortController.signal.addEventListener("abort", () => {
			aborted = true;
		});

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					cleanupNoSessionSessionFile() {},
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

	void it("reports the original hard timeout when the wrap-up restart misses its reserve", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
			timeoutWarnThreshold: 50,
		});

		let generation = 0;
		let releaseFirstPoll: (() => void) | undefined;
		let firstSurfaceClosed = false;

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface() {
						firstSurfaceClosed = true;
						releaseFirstPoll?.();
					},
					async restartForTimeoutWrapUp(_current, restartSignal) {
						await new Promise<void>((resolve) => {
							const timer = setTimeout(resolve, 10_000);
							timer.unref?.();
							restartSignal.addEventListener(
								"abort",
								() => {
									clearTimeout(timer);
									resolve();
								},
								{ once: true },
							);
						});
					},
					async waitForExit() {
						generation += 1;

						if (generation === 1) {
							if (!firstSurfaceClosed) {
								await new Promise<void>((resolve) => {
									releaseFirstPoll = resolve;
								});
							}

							return { reason: "sentinel", exitCode: 0 };
						}

						return { reason: "done", exitCode: 0 };
					},
				},
				new AbortController().signal,
			),
			6000,
			"interactive restart reserve timeout",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, 1);
		assert.match(result.summary, /Halfway through the sweep\./);
	});

	void it("does not let an old close retry target the replacement pane", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 2 },
			timeoutWarnThreshold: 50,
			surface: "original-surface",
		});

		let generation = 0;
		let originalCloseCalls = 0;
		let releaseFirstPoll: (() => void) | undefined;
		let replacementFinished = false;
		let replacementClosedEarly = false;
		let originalCloseRetried!: () => void;

		const retried = new Promise<void>((resolve) => {
			originalCloseRetried = resolve;
		});

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface(current: RunningSubagent) {
						if (current.surface === "original-surface") {
							originalCloseCalls += 1;
							releaseFirstPoll?.();

							if (originalCloseCalls === 1) {
								throw new Error("transient close failure");
							}

							originalCloseRetried();

							return;
						}

						if (current.surface === "replacement-surface" && !replacementFinished) {
							replacementClosedEarly = true;
						}
					},
					async restartForTimeoutWrapUp(current: RunningSubagent) {
						current.surface = "replacement-surface";
						appendFileSync(
							sessionFile,
							`${JSON.stringify({
								type: "message",
								id: "replacement-report",
								message: { role: "assistant", content: [{ type: "text", text: "Replacement report." }] },
							})}\n`,
						);
					},
					async waitForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
						generation += 1;

						if (generation === 1) {
							if (originalCloseCalls === 0) {
								const closed = new Promise<void>((resolve) => {
									releaseFirstPoll = resolve;
								});

								options.onTick?.(0);
								await closed;
							}

							return { reason: "sentinel", exitCode: 0 };
						}

						await retried;
						replacementFinished = true;

						return { reason: "done", exitCode: 0 };
					},
				},
				new AbortController().signal,
			),
			4000,
			"replacement close retry",
		);

		assert.equal(result.timedOut, undefined);
		assert.equal(replacementClosedEarly, false, "an old retry must stay bound to the original pane");
	});

	void it("cancels an interactive replacement created after manual stop during restart", async () => {
		const sessionFile = makeSession();
		const controller = new AbortController();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 4 },
			timeoutWarnThreshold: 25,
			surface: "original-surface",
			abortController: controller,
		});

		let generation = 0;
		let releaseFirstPoll: (() => void) | undefined;
		let restartEntered!: () => void;
		let releaseRestart!: () => void;

		const restartReleased = new Promise<void>((resolve) => {
			releaseRestart = resolve;
		});

		const entered = new Promise<void>((resolve) => {
			restartEntered = resolve;
		});

		let replacementClosed = false;
		let originalClosed = false;

		const closeSurface = async (current: RunningSubagent) => {
			if (current.surface === "original-surface") {
				originalClosed = true;
				releaseFirstPoll?.();
			}

			if (current.surface === "replacement-surface") replacementClosed = true;
		};

		const resultPromise = watchSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				closeRunningSurface: closeSurface,
				async restartForTimeoutWrapUp(current: RunningSubagent) {
					restartEntered();
					await restartReleased;
					current.surface = "replacement-surface";
					appendFileSync(
						sessionFile,
						`${JSON.stringify({
							type: "message",
							id: "cancelled-pane-report",
							message: { role: "assistant", content: [{ type: "text", text: "Must not complete." }] },
						})}\n`,
					);
				},
				async waitForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
					generation += 1;

					if (generation === 1) {
						if (!originalClosed) {
							const closed = new Promise<void>((resolve) => {
								releaseFirstPoll = resolve;
							});

							options.onTick?.(0);
							await closed;
						}

						return { reason: "sentinel", exitCode: 0 };
					}

					return { reason: "done", exitCode: 0 };
				},
			},
			controller.signal,
		);

		await settleWithin(entered, 2500, "interactive restart entry");
		const stopping = stopRunningSubagentWithDeps(running, closeSurface);
		releaseRestart();
		await stopping;
		const result = await settleWithin(resultPromise, 3000, "interactive manual stop during restart");

		assert.equal(result.error, "cancelled");
		assert.equal(replacementClosed, true, "a pane created after abort must be closed");
	});
});
