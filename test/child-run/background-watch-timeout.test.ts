import { ChildProcess, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { type MockTimers, mock } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { STOP_ESCALATION_MS } from "../../src/process/process-group-stop.ts";
import {
	hasSubagentExitSidecar,
	type SubagentExitRecord,
	writeSubagentExitSidecar,
} from "../../src/session/exit-sidecar.ts";
import { encodeProgressStamp, writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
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
	} = {},
) {
	return {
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

	void it("keeps a no-session child without a transcript alive while its stamps change, and stops it when they end", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = join(createTestDir(), "never-written.jsonl");
		assert.equal(existsSync(sessionFile), false);
		const child = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];
		const running = makeRunning(sessionFile, child, { idleTimeoutSeconds: 2 }, { noSession: true });

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			makeRuntime(signals, child, sessionFile),
			new AbortController().signal,
		);

		for (let completedCalls = 1; completedCalls <= 20; completedCalls++) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each nested call ends 300 ms after the one before it.
			await clock.advance(300);
			writeSubagentProgressSidecar(sessionFile, encodeProgressStamp(completedCalls, Date.now()));
		}

		assert.deepEqual(signals, [], "stopped while nested calls were still completing");
		const result = await clock.settle(watching, 5000, "silence after the script");
		assert.equal(result.timedOut, "idle-timeout", "silence after the script still spends the idle budget");
		assert.deepEqual(signals, ["SIGTERM"]);
	});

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
		const running = makeRunning(sessionFile, child, { idleTimeoutSeconds: 1 });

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
