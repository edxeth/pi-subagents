import { stopChildProcesses } from "../../src/child-run/stop-running.ts";
import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { type MockTimers, mock } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { STOP_ESCALATION_MS } from "../../src/process/process-group-stop.ts";
import {
	hasSubagentExitSidecar,
	type SubagentExitRecord,
	writeSubagentExitSidecar,
} from "../../src/session/exit-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import type { RunningSubagent, SubagentTimeoutBudget } from "../../src/types.ts";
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
import { ChildWithPid } from "../support/child-with-pid.ts";
import { FAKE_GROUP_PID, groupGoneAt, groupThatExists, PS_IS_MISSING } from "../support/fake-process-group.ts";
import { mockWatchClock } from "../support/watch-clock.ts";

const dirs: string[] = [];

function pidOf(child: ChildProcess) {
	if (child.pid === undefined) throw new Error("The spawned child has no pid.");

	return child.pid;
}

class ExitedChild extends ChildProcess {
	override readonly pid = 42;
	override exitCode: number | null = 0;
}

function advance(timers: MockTimers, ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 1) timers.tick(1);
}

function appendAssistantEntry(sessionFile: string, id: string, text: string) {
	appendFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			id,
			message: { role: "assistant", content: [{ type: "text", text }] },
		})}\n`,
	);
}

function appendRuntimeSteer(sessionFile: string, id: string, text: string) {
	appendFileSync(
		sessionFile,
		`${JSON.stringify({
			type: "message",
			id,
			message: { role: "user", content: [{ type: "text", text }] },
		})}\n`,
	);
}

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(
	sessionFile: string,
	childProcess: ChildProcess,
	timeoutBudget: SubagentTimeoutBudget,
	overrides: Partial<RunningSubagent> = {},
) {
	const runningSubagent: RunningSubagent = {
		id: "timeout-child",
		name: "timeout-child",
		task: "Loop forever",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		timeoutBudget,
		childProcess,
		...overrides,
	};

	return runningSubagent;
}

function makeRuntime(
	signals: Array<NodeJS.Signals>,
	child: ChildProcess,
	sessionFile: string,
	options: {
		exitCode?: number;
		sidecar?: SubagentExitRecord | null;
		restartForTimeoutWrapUp?: (running: RunningSubagent) => Promise<void>;
	} = {},
) {
	return {
		async restartForTimeoutWrapUp(running: RunningSubagent) {
			if (!options.restartForTimeoutWrapUp) throw new Error("unexpected timeout wrap-up restart");
			await options.restartForTimeoutWrapUp(running);
		},
		terminateBackgroundChildProcess(_running: RunningSubagent, signal: NodeJS.Signals) {
			signals.push(signal);

			if (signal !== "SIGTERM") return;
			const sidecar = options.sidecar === undefined ? ({ type: "done" } as const) : options.sidecar;

			if (sidecar) writeSubagentExitSidecar(sessionFile, sidecar);
			child.emit("exit", options.exitCode ?? 0);
		},
	};
}

async function runExitSidecarRace(timerOrder: "group" | "poll") {
	const sessionFile = makeSession();
	const child = new ExitedChild();
	const exitedAt = Date.now();

	const goneAt = exitedAt + (timerOrder === "group" ? 25 : 1000);

	const running = makeRunning(sessionFile, child, {}, { timeoutExpiry: { kind: "timeout", seconds: 1 } });

	const resultPromise = watchBackgroundSubagentWithRuntime(
		running,
		{
			restartForTimeoutWrapUp: refuseWrapUpRestart,
			terminateBackgroundChildProcess() {},
		},
		new AbortController().signal,
		{ processProbe: groupGoneAt(goneAt), readProcessTable: PS_IS_MISSING },
	);

	writeSubagentExitSidecar(sessionFile, {
		type: "ping",
		name: "child",
		message: "needs help",
		outputTokens: 42,
		contextTokens: 17,
		contextWindow: 100,
	});
	child.emit("exit", 0);

	if (timerOrder === "group") {
		mock.timers.tick(25);
	} else {
		mock.timers.tick(1000);
	}

	return resultPromise;
}

void describe("background watcher timeout budgets", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("settles when the process group died before the exit listener attached", async (t) => {
		const clock = mockWatchClock(t);
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const running = makeRunning(makeSession(), child, {}, { noSession: true, timeoutBudget: undefined });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
			{ processProbe: groupThatExists(() => false) },
		);

		const result = await clock.settle(watching, 2500, "dead child without exit event");
		assert.equal(result.exitCode, 1);
	});

	void it("keeps the exit sidecar result when group and watcher polls race", async () => {
		mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });

		try {
			const groupFirst = await runExitSidecarRace("group");
			mock.timers.reset();
			mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
			const pollFirst = await runExitSidecarRace("poll");

			for (const result of [groupFirst, pollFirst]) {
				assert.equal(result.exitCode, 0);
				assert.equal(result.timedOut, undefined);
				assert.deepEqual(result.ping, { name: "child", message: "needs help" });
				assert.equal(result.outputTokens, 42);
				assert.equal(result.contextTokens, 17);
				assert.equal(result.contextWindow, 100);
				assert.equal(result.summarySource, "runtime");
				assert.equal(result.errorMessage, undefined);
				assert.ok(result.sessionFile);
				assert.equal(hasSubagentExitSidecar(result.sessionFile), false);
				assert.equal(readSubagentTimeoutSidecar(result.sessionFile), null);
			}

			assert.equal(groupFirst.summary, pollFirst.summary);
		} finally {
			mock.timers.reset();
		}
	});

	void it("keeps a live Windows child supervised until its real exit", async () => {
		const sessionFile = makeSession();

		const child = spawn(
			process.execPath,
			["-e", "process.stdin.resume(); process.stdin.on('end', () => process.exit(0))"],
			{
				stdio: ["pipe", "ignore", "ignore"],
			},
		);

		const running = makeRunning(sessionFile, child, {}, { noSession: true });
		running.timeoutBudget = undefined;
		const probedPids: number[] = [];

		let platform: NodeJS.Platform = "linux";

		const processProbe = {
			get platform() {
				return platform;
			},
			kill(pid: number, signal: NodeJS.Signals | number = 0) {
				probedPids.push(pid);

				if (pid < 0) {
					platform = "win32";
					throw Object.assign(new Error("unsupported process group probe"), { code: "EINVAL" });
				}

				return process.kill(pid, signal);
			},
		};

		const polls = [createDeferred<undefined>(), createDeferred<undefined>()];
		let pollCount = 0;

		const onPoll = () => {
			polls[pollCount]?.resolve(undefined);
			pollCount += 1;
		};

		const options = { processProbe, onPoll };
		let settled = false;

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
			options,
		).then((result) => {
			settled = true;

			return result;
		});

		try {
			await polls[0]?.promise;
			assert.equal(settled, false);
			assert.deepEqual(probedPids, [-pidOf(child)]);
			await polls[1]?.promise;
			assert.equal(settled, false, "a live child stays supervised after the platform turned out to be Windows");
			assert.ok(probedPids.includes(pidOf(child)), "later polls probe the child itself");
			child.stdin?.end();
			const result = await resultPromise;
			assert.equal(result.exitCode, 0);
		} finally {
			if (child.exitCode === null) child.kill("SIGKILL");
			await resultPromise;
		}
	});

	void it("reports the kill even though the dying child publishes a done sidecar and exits cleanly", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		const result = await clock.settle(watching, 2500, "the watch");

		assert.deepEqual(signals, ["SIGTERM"]);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, 1);
		assert.notEqual(result.exitCode, 0);
		assert.equal(result.timeoutBlocksResume, undefined);
		assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
			kind: "timeout",
			blocksResume: false,
			budget: { timeoutSeconds: 1 },
		});
	});

	void it("kills a child that stops writing to its session", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const running = makeRunning(sessionFile, child, { idleTimeoutSeconds: 1 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		const result = await clock.settle(watching, 2500, "the watch");

		assert.deepEqual(signals, ["SIGTERM"]);
		assert.equal(result.timedOut, "idle-timeout");
		assert.equal(result.timedOutAfter, 1);
		assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
			kind: "idle-timeout",
			blocksResume: false,
			budget: { idleTimeoutSeconds: 1 },
		});
	});

	for (const ephemeral of [false, true]) {
		void it(`counts nested tool completions as progress ${ephemeral ? "of a no-session child without a transcript" : "while the session file is silent"}`, async (t) => {
			const clock = mockWatchClock(t);
			const sessionFile = ephemeral ? join(createTestDir(), "never-written.jsonl") : makeSession();
			assert.equal(existsSync(sessionFile), !ephemeral);
			const child = new ChildProcess();
			const signals: Array<NodeJS.Signals> = [];
			const running = makeRunning(sessionFile, child, { idleTimeoutSeconds: 2 }, { noSession: ephemeral });

			const watching = watchBackgroundSubagentWithRuntime(
				running,
				makeRuntime(signals, child, sessionFile),
				new AbortController().signal,
			);

			for (let completedCalls = 1; completedCalls <= 15; completedCalls++) {
				// oxlint-disable-next-line eslint/no-await-in-loop -- Each nested call ends 300 ms after the one before it.
				await clock.advance(300);
				writeSubagentProgressSidecar(sessionFile, String(completedCalls));
			}

			assert.deepEqual(signals, [], "stopped while nested calls were still completing");
			const result = await clock.settle(watching, 3500, "silence after the script");
			assert.equal(result.timedOut, "idle-timeout", "silence after the script still spends the idle budget");
			assert.deepEqual(signals, ["SIGTERM"]);
		});
	}

	void it("records the resume block the agent asked for", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 }, { timeoutBlocksResume: true });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime([], child, sessionFile),
			new AbortController().signal,
		);

		const result = await clock.settle(watching, 2500, "the watch");

		assert.equal(result.timeoutBlocksResume, true);
		assert.deepEqual(readSubagentTimeoutSidecar(sessionFile), {
			kind: "timeout",
			blocksResume: true,
			budget: { timeoutSeconds: 1 },
		});
	});

	void it("lets a child that asked for help keep its ping", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime([], child, sessionFile, { sidecar: { type: "ping", name: "child", message: "stuck" } }),
			new AbortController().signal,
		);

		const result = await clock.settle(watching, 2500, "the watch");

		assert.equal(result.timedOut, undefined);
		assert.equal(result.ping?.message, "stuck");
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("does not kill a child that published its outcome before the deadline", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		writeSubagentExitSidecar(sessionFile, { type: "done" });
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		advance(t.mock.timers, 1600);
		const signalsAfterDeadline = [...signals];
		child.emit("exit", 0);
		const result = await resultPromise;

		assert.deepEqual(signalsAfterDeadline, [], "a child that already finished must not be killed");
		assert.equal(result.timedOut, undefined);
		assert.equal(result.exitCode, 0);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("keeps a working child alive past the idle budget while its session grows", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const running = makeRunning(sessionFile, child, { idleTimeoutSeconds: 2 });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		for (let tick = 0; tick < 4; tick++) {
			advance(t.mock.timers, 900);
			appendAssistantEntry(sessionFile, `m${tick}`, `Still working, step ${tick}.`);
		}

		const signalsWhileWorking = [...signals];

		writeSubagentExitSidecar(sessionFile, { type: "done" });
		child.emit("exit", 0);
		const result = await resultPromise;

		assert.deepEqual(signalsWhileWorking, [], "a child that keeps producing must not be killed");
		assert.equal(result.timedOut, undefined);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("does not let a runtime-written prompt restart the idle clock", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const running = makeRunning(sessionFile, child, { idleTimeoutSeconds: 2 });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		advance(t.mock.timers, 1200);
		appendRuntimeSteer(sessionFile, "warn", "You have produced no output for 1s of your 2s idle budget.");
		advance(t.mock.timers, 1400);

		assert.deepEqual(signals, ["SIGTERM"], "the parent prompt must not buy the child a second budget");
		const result = await resultPromise;
		assert.equal(result.timedOut, "idle-timeout");
	});

	void it("interrupts an uncooperative generation at the warning threshold, between two polls, and completes its wrap-up under the original deadline", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildProcess();
		const signals: Array<{ signal: NodeJS.Signals; at: number }> = [];
		let restarts = 0;
		const running = makeRunning(sessionFile, firstChild, { timeoutSeconds: 2 }, { timeoutWarnThreshold: 25 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				terminateBackgroundChildProcess(_running, signal) {
					signals.push({ signal, at: Date.now() - running.startTime });
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					firstChild.emit("exit", 0);
				},
				async restartForTimeoutWrapUp(current) {
					restarts += 1;
					current.childProcess = wrapUpChild;
					appendAssistantEntry(sessionFile, "wrap-up", "Reported the committed work after interruption.");
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					setTimeout(() => wrapUpChild.emit("exit", 0), 900);
				},
			},
			new AbortController().signal,
		);

		const result = await clock.settle(watching, 4000, "timeout wrap-up restart");

		assert.deepEqual(signals, [{ signal: "SIGTERM", at: 500 }], "the deadline does not wait for the 1 s poll");
		assert.equal(restarts, 1);
		assert.equal(result.timedOut, undefined);
		assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 2, threshold: 25 });
		assert.match(result.summary, /Reported the committed work after interruption/);
		assert.equal(result.elapsed, 1, "the wrap-up counts from the launch rather than receive a fresh budget");
	});

	void it("does not restart until the interrupted process group is fully gone", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const firstChild = new ChildWithPid(FAKE_GROUP_PID);
		const wrapUpChild = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		let stubbornDescendantRuns = true;
		let descendantRanAtRestart = true;
		const running = makeRunning(sessionFile, firstChild, { timeoutSeconds: 4 }, { timeoutWarnThreshold: 50 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				terminateBackgroundChildProcess(_current, signal) {
					signals.push(signal);

					if (signal === "SIGTERM") firstChild.emit("exit", 0);
					else stubbornDescendantRuns = false;
				},
				async restartForTimeoutWrapUp(current) {
					descendantRanAtRestart = stubbornDescendantRuns;
					current.childProcess = wrapUpChild;
					appendAssistantEntry(sessionFile, "reaped-wrap-up", "Old group reaped before report.");
					writeSubagentExitSidecar(sessionFile, { type: "done" });
					setTimeout(() => wrapUpChild.emit("exit", 0), 10);
				},
			},
			new AbortController().signal,
			{
				timeoutKillEscalationMs: 200,
				processProbe: groupThatExists(() => stubbornDescendantRuns),
				readProcessTable: async () => ` ${FAKE_GROUP_PID} S\n`,
			},
		);

		const result = await clock.settle(watching, 8000, "stubborn descendant wrap-up");

		assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
		assert.equal(descendantRanAtRestart, false, "the replacement must not overlap a stubborn old descendant");
		assert.equal(result.timedOut, undefined);
		assert.match(result.summary, /Old group reaped before report/);
	});

	void it("reports the original hard timeout when restart preparation spends the reserve", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];

		const running = makeRunning(
			sessionFile,
			firstChild,
			{ timeoutSeconds: 2 },
			{
				timeoutWarnThreshold: 50,
			},
		);

		const result = await clock.settle(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					terminateBackgroundChildProcess(current, signal) {
						signals.push(signal);

						if (current.childProcess === firstChild) {
							writeSubagentExitSidecar(sessionFile, { type: "done" });
							firstChild.emit("exit", 0);

							return;
						}

						wrapUpChild.emit("exit", signal === "SIGKILL" ? 137 : 143);
					},
					async restartForTimeoutWrapUp(current, restartSignal) {
						await once(restartSignal, "abort");
						current.childProcess = wrapUpChild;
						appendAssistantEntry(sessionFile, "late-wrap-up", "This report started too late.");
						setTimeout(() => wrapUpChild.emit("exit", 0), 20);
					},
				},
				new AbortController().signal,
			),
			5000,
			"late restart hard timeout",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, 2);
		assert.ok(signals.length >= 2, "the late replacement must be terminated rather than reported as success");
	});

	void it("cancels a replacement created after manual stop during restart", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const controller = new AbortController();
		let restartEntered!: () => void;

		const entered = new Promise<void>((resolve) => {
			restartEntered = resolve;
		});

		const running = makeRunning(
			sessionFile,
			firstChild,
			{ timeoutSeconds: 4 },
			{
				timeoutWarnThreshold: 25,
				abortController: controller,
			},
		);

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				terminateBackgroundChildProcess(current, signal) {
					signals.push(signal);

					if (current.childProcess === firstChild) {
						writeSubagentExitSidecar(sessionFile, { type: "done" });
						firstChild.emit("exit", 0);

						return;
					}

					wrapUpChild.emit("exit", signal === "SIGKILL" ? 137 : 143);
				},
				async restartForTimeoutWrapUp(current, restartSignal) {
					restartEntered();
					await once(restartSignal, "abort");
					current.childProcess = wrapUpChild;
					appendAssistantEntry(sessionFile, "cancelled-wrap-up", "Must not be reported as complete.");
					setTimeout(() => wrapUpChild.emit("exit", 0), 20);
				},
			},
			controller.signal,
		);

		await clock.settle(entered, 2500, "restart entry");
		await stopChildProcesses(running, async () => {});
		const result = await clock.settle(resultPromise, 3000, "manual stop during restart");

		assert.equal(result.error, "cancelled");
		assert.notEqual(result.exitCode, 0);
		assert.ok(signals.length >= 2, "the replacement created after abort must be terminated");
	});

	void it("never bounds a child whose agent set no budget", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: 1_000 });
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const running = makeRunning(sessionFile, child, {});
		running.timeoutBudget = undefined;

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		advance(t.mock.timers, 2500);
		const signalsWhileWorking = [...signals];

		writeSubagentExitSidecar(sessionFile, { type: "done" });
		child.emit("exit", 0);
		const result = await resultPromise;
		advance(t.mock.timers, 2 * STOP_ESCALATION_MS);

		assert.deepEqual(signalsWhileWorking, []);
		assert.equal(result.timedOut, undefined);
		assert.equal(running.timeoutExpiry, undefined);
		assert.deepEqual(signals, [], "a settled watch leaves no kill timer armed");
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
	});

	void it("leaves no sidecar behind for an ephemeral child", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 }, { noSession: true });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime([], child, sessionFile),
			new AbortController().signal,
		);

		const result = await clock.settle(watching, 2500, "the watch");

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.sessionFile, undefined);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null);
		assert.equal(hasSubagentExitSidecar(sessionFile), false, "an ephemeral child must leave no sidecar residue");
	});

	void it("escalates to SIGKILL against a child that publishes a done sidecar on the first signal but does not die", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const child = new ChildWithPid(FAKE_GROUP_PID);
		const signals: Array<NodeJS.Signals> = [];
		let groupRuns = true;
		const running = makeRunning(sessionFile, child, { timeoutSeconds: 1 });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess(_running: RunningSubagent, signal: NodeJS.Signals) {
					signals.push(signal);

					if (signal === "SIGTERM") {
						writeSubagentExitSidecar(sessionFile, { type: "done" });

						return;
					}

					groupRuns = false;
					child.emit("exit", 137);
				},
			},
			new AbortController().signal,
			{
				timeoutKillEscalationMs: 300,
				processProbe: groupThatExists(() => groupRuns),
				readProcessTable: PS_IS_MISSING,
			},
		);

		const result = await clock.settle(watching, 5000, "publishing-but-alive child");

		assert.deepEqual(
			signals,
			["SIGTERM", "SIGKILL"],
			"a kill-induced done sidecar must not buy a still-running child its life",
		);
		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, undefined);
	});
});
