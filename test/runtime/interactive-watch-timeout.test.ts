import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { createInteractiveDeadlineClock } from "../../src/runtime/interactive-deadline-clock.ts";
import { watchSubagentWithRuntime } from "../../src/runtime/interactive-watch.ts";
import { stopRunningSubagentWithDeps } from "../../src/runtime/running-registry.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/session/timeout-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	beforeEach,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
	sleep,
} from "../support/index.ts";

const dirs: string[] = [];

let savedMux: string | undefined;

function settleWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`watcher did not settle within ${ms}ms: ${label}`)), ms);
			timer.unref?.();
		}),
	]);
}

function makeSession(): string {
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

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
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
}

/**
 * What the parent is told once a pane child's budget is spent.
 *
 * Scope, stated plainly: a mux surface cannot be faked here, so every case
 * below drives the failed-poll path with an expiry already recorded. That is
 * the outcome-shaping half of the interactive timeout. The other half — the
 * poll tick that notices the expiry, closes the pane, and the try-branch that
 * shapes a result from a real PollResult — is covered by the live pane repro,
 * not by this file. Do not read a green run here as proof the pane dies.
 */
void describe("interactive watcher timeout outcome", () => {
	beforeEach(() => {
		savedMux = process.env.PI_SUBAGENT_MUX;
		// Pin the backend away from zellij so the file-polling branch is not taken
		// on a machine that happens to have zellij installed.
		process.env.PI_SUBAGENT_MUX = "tmux";
	});

	afterEach(() => {
		if (savedMux == null) delete process.env.PI_SUBAGENT_MUX;
		else process.env.PI_SUBAGENT_MUX = savedMux;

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
		// The child published its own completion before the budget ran out; the
		// watcher tick that notices the expired deadline must not overwrite that
		// outcome with a timeout.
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
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface() {},
					// Fake only the mux poll: deliver one watcher tick exactly as
					// the real poll loop does each interval, then report the
					// child's own done sentinel.
					pollForExit: async (_surface, _signal, options) => {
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
			{ cleanupNoSessionSessionFile() {}, async closeRunningSurface() {} },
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
		// Closing the surface makes the child's Pi process shut down and record an
		// ordinary completion. That must not erase the timeout.
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			timeoutBudget: { timeoutSeconds: 1 },
			timeoutExpiry: { kind: "timeout", seconds: 1 },
		});

		const result = await watchSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, async closeRunningSurface() {} },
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
			{ cleanupNoSessionSessionFile() {}, async closeRunningSurface() {} },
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
			{ cleanupNoSessionSessionFile() {}, async closeRunningSurface() {} },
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
				async pollForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
					generation += 1;

					if (generation === 1) {
						await sleep(1050);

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
			// A due wrap-up already recorded; the next finished generation must
			// restart into wrap-up mode or fail loudly.
			timeoutWrapUp: { kind: "timeout", seconds: 2, threshold: 50 },
		});

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface() {},
					// No restartForTimeoutWrapUp: the runtime cannot continue.
					pollForExit: async () => ({ reason: "sentinel", exitCode: 0 }),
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
					async pollForExit() {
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

	void it("does not rearm the deadline clock after the child completed its own outcome", async () => {
		const sessionFile = makeSession();
		// The child published its completion, then the deadline crossed: the
		// sidecar owns the verdict, and the already-past deadline must not
		// rearm itself into a 1 ms self-tick loop.
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const realSetTimeout = globalThis.setTimeout;
		let armedTimers = 0;
		const wait = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

		type RealSetTimeout = typeof setTimeout;

		// SAFETY: the watcher reads setTimeout from globalThis; a counting
		// delegate with the same call shape is the only way to observe the
		// deadline clock's timer arming from a test.
		const counting = ((...args: Parameters<RealSetTimeout>) => {
			armedTimers += 1;

			return realSetTimeout(...args);
			// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- see SAFETY above
		}) as RealSetTimeout;

		globalThis.setTimeout = counting;

		try {
			const clock = createInteractiveDeadlineClock(
				running,
				() => {},
				() => {},
			);

			await wait(80);
			clock.dispose();

			assert.ok(
				armedTimers <= 3,
				`a sidecar-suppressed expiry must not rearm the deadline clock (${armedTimers} timers armed in 80ms)`,
			);
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
	});

	void it("does not report an expiry the exit sidecar already owns", async () => {
		const sessionFile = makeSession();
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const expirations: Array<{ kind: string; seconds?: number }> = [];

		const clock = createInteractiveDeadlineClock(
			running,
			(e) => {
				expirations.push({ kind: e.kind, seconds: e.seconds });
			},
			() => {},
		);

		await sleep(50);
		clock.dispose();

		// The sidecar owns the verdict: the deadline callback must never fire.
		assert.deepEqual(expirations, []);
	});

	void it("reports the hard expiry once when the deadline crosses without a sidecar", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 2000,
			timeoutBudget: { timeoutSeconds: 1 },
		});

		const expirations: Array<{ kind: string; seconds?: number }> = [];
		const wrapUps: unknown[] = [];

		const realSetTimeout = globalThis.setTimeout;

		let armedTimers = 0;

		type RealSetTimeout = typeof setTimeout;

		const wait = (ms: number) => new Promise<void>((resolve) => realSetTimeout(resolve, ms));

		// The deadline clock reads setTimeout from globalThis; a counting delegate
		// with the same call shape is the only way to observe rearming. Carrying
		// over the original's own properties keeps the delegate assignable to the
		// full global setTimeout type without a type assertion.
		const counting: RealSetTimeout = Object.assign((...args: Parameters<RealSetTimeout>) => {
			armedTimers += 1;

			return realSetTimeout(...args);
		}, realSetTimeout);

		globalThis.setTimeout = counting;

		try {
			const clock = createInteractiveDeadlineClock(
				running,
				(e) => {
					expirations.push({ kind: e.kind, seconds: e.seconds });
				},
				(w) => {
					wrapUps.push(w);
				},
			);

			await wait(50);
			clock.dispose();

			// Hard expiry takes precedence: one timeout report, no wrap-up report,
			// and the expiry is recorded so later ticks cannot re-report it. With
			// no deadline left, arming must also stop: a spent budget must not
			// rearm itself into a 1ms self-tick loop.
			assert.deepEqual(expirations, [{ kind: "timeout", seconds: 1 }]);
			assert.deepEqual(wrapUps, []);
			assert.equal(running.timeoutExpiry && running.timeoutExpiry.kind, "timeout");
			assert.ok(armedTimers <= 3, `a spent budget must not rearm itself (${armedTimers} timers armed in 50ms)`);
		} finally {
			globalThis.setTimeout = realSetTimeout;
		}
	});

	void it("does not fire a tick into a settled watch after dispose", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 0.05 },
		});

		const expirations: unknown[] = [];

		const clock = createInteractiveDeadlineClock(
			running,
			() => {
				expirations.push("expire");
			},
			() => {},
		);

		clock.dispose();
		await sleep(120);

		// Dispose owns the single live timer: the pending deadline must not
		// fire into a watch that already returned its result.
		assert.deepEqual(expirations, []);
	});

	void it("does not report an expiry while the hard budget is unspent", () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: 60 },
		});

		const expirations: unknown[] = [];

		const clock = createInteractiveDeadlineClock(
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

	void it("does not count runtime-written session traffic as child progress", () => {
		const dir = createTestDir();
		dirs.push(dir);

		const sessionFile = createSessionFile(dir, [
			{ type: "session", id: "sess", version: 3 },
			{ type: "message", id: "u1", message: { role: "user", content: [{ type: "text", text: "prompt" }] } },
			{ type: "message", id: "a1", message: { role: "assistant", content: [{ type: "text", text: "work" }] } },
		]);

		const running = makeRunning(sessionFile, { timeoutBudget: { timeoutSeconds: 60 } });

		const clock = createInteractiveDeadlineClock(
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

		// Only the child's own output restarts the idle clock; a prompt the
		// runtime wrote into the session is not child progress.
		assert.equal(running.lastProgressAt, before);

		// The child's own output does restart it.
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

		const clock = createInteractiveDeadlineClock(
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

		const clock = createInteractiveDeadlineClock(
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
					cleanupNoSessionSessionFile() {},
					async closeRunningSurface() {
						throw new Error("pane refuses to die");
					},
					async pollForExit(_surface, signal) {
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
						// The wrap-up continuation never finishes inside its reserve; it
						// still honors the restart abort the deadline fires.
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
					async pollForExit() {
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
					async pollForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
						generation += 1;

						if (generation === 1) {
							await sleep(1050);

							const closed = new Promise<void>((resolve) => {
								releaseFirstPoll = resolve;
							});

							options.onTick?.(0);
							await closed;

							return { reason: "sentinel", exitCode: 0 };
						}

						await sleep(400);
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
					await sleep(100);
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
				async pollForExit(_surface: string, _signal: AbortSignal, options: { onTick?: (elapsed: number) => void }) {
					generation += 1;

					if (generation === 1) {
						await sleep(1050);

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
		await stopRunningSubagentWithDeps(running, closeSurface);
		const result = await settleWithin(resultPromise, 3000, "interactive manual stop during restart");

		assert.equal(result.error, "cancelled");
		assert.equal(replacementClosed, true, "a pane created after abort must be closed");
	});
});
