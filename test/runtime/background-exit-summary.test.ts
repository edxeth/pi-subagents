import { appendFileSync } from "node:fs";
import { ChildProcess, spawn } from "node:child_process";
import { mock } from "node:test";
import {
	buildBackgroundCancellationResult,
	buildBackgroundWrapUpStartupFailure,
} from "../../src/runtime/background-exit-summary.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/session/timeout-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync, sleep } from "../support/index.ts";

const dirs: string[] = [];

const spawnedGroups: number[] = [];

function pidOf(child: ChildProcess): number {
	if (child.pid === undefined) throw new Error("The spawned child has no pid.");

	return child.pid;
}

function spawnDetachedGroup(): number {
	const proc = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
	proc.unref();
	spawnedGroups.push(pidOf(proc));

	return pidOf(proc);
}

function killSpawnedGroups(): void {
	for (const pid of spawnedGroups.splice(0)) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch {}
	}
}

function makeSession(): string {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(
	sessionFile: string,
	childProcess: ChildProcess,
	timeoutBudget: Partial<NonNullable<RunningSubagent["timeoutBudget"]>> = {},
	overrides: Partial<RunningSubagent> = {},
): RunningSubagent {
	return {
		id: "exit-summary-child",
		name: "exit-summary-child",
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
}

function settleWithin<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`watcher did not settle within ${ms}ms: ${label}`)), ms);
			timer.unref?.();
		}),
	]);
}

void describe("background exit summary and reap", () => {
	afterEach(() => {
		killSpawnedGroups();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("reaps a background child once its terminal report stops changing", async () => {
		const sessionFile = makeSession();
		appendFileSync(
			sessionFile,
			`${JSON.stringify({
				type: "message",
				id: "final-report",
				message: { role: "assistant", content: [{ type: "text", text: "Final report." }] },
			})}\n`,
		);
		const child = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(sessionFile, child, {}, { autoExit: true });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess(_r: RunningSubagent, signal: NodeJS.Signals) {
					signals.push(signal);
				},
			},
			new AbortController().signal,
		);

		// Two poll ticks roughly a second apart must see the identical summary
		// and then reap; wait it out instead of assuming wall-clock timing.
		const reapDeadline = Date.now() + 6000;

		while (signals.length === 0 && Date.now() < reapDeadline) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Reaping: each probe follows the previous interval elapsing.
			await sleep(100);
		}

		assert.ok(signals.length >= 1, "a stable terminal summary one second apart must reap the child");
		assert.equal(signals[0], "SIGTERM");

		child.emit("exit", 0);
		await resultPromise;
	});

	void it("summarizes a failed exit from its stderr tail when the transcript is silent", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {});
		running.stderrTail = "boom: disk full\n";

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 3);

		const result = await resultPromise;

		assert.equal(result.exitCode, 3);
		assert.equal(result.summary, "Background agent exited with code 3\n\nboom: disk full");
		assert.equal(result.summarySource, "runtime");
	});

	void it("keeps stdout as the summary of a clean exit without transcript output", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {});
		running.stdoutTail = "  streamed answer  \n";

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 0);

		const result = await resultPromise;

		assert.equal(result.summary, "streamed answer");
		assert.equal(result.summarySource, "subagent");
	});

	void it("reports a silent clean exit as without output", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 0);

		const result = await resultPromise;

		assert.equal(result.summary, "Background agent exited without output");
		assert.equal(result.summarySource, "runtime");
	});

	void it("reports a non-zero exit without stderr as a plain code", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 2);

		const result = await resultPromise;

		assert.equal(result.summary, "Background agent exited with code 2");
		assert.equal(result.summarySource, "runtime");
	});

	void it("carries no-session and block-resume verdicts into a restart reserve timeout", async () => {
		const sessionFile = `${createTestDir()}/never-written.jsonl`;
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildProcess();
		const signals: Array<NodeJS.Signals> = [];

		const running = makeRunning(
			sessionFile,
			firstChild,
			{ timeoutSeconds: 1 },
			{
				timeoutWarnThreshold: 50,
				noSession: true,
				timeoutBlocksResume: true,
			},
		);

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess(current, signal) {
						signals.push(signal);

						if (current.childProcess === firstChild) {
							firstChild.emit("exit", 0);

							return;
						}

						wrapUpChild.emit("exit", signal === "SIGKILL" ? 137 : 143);
					},
					async restartForTimeoutWrapUp(current) {
						await sleep(900);
						current.childProcess = wrapUpChild;
						setTimeout(() => wrapUpChild.emit("exit", 0), 20);
					},
				},
				new AbortController().signal,
			),
			5000,
			"no-session restart reserve timeout",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.sessionFile, undefined);
		assert.equal(result.timeoutBlocksResume, true);
		assert.equal(readSubagentTimeoutSidecar(sessionFile), null, "a no-session child has nowhere to write a verdict");
	});

	void it("records the kill failure when a timed-out replacement group survives escalation", async () => {
		const sessionFile = makeSession();
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildProcess();
		// A real live process group for the replacement, so the escalation loop
		// must give up and record the kill failure.
		Object.defineProperty(wrapUpChild, "pid", { value: spawnDetachedGroup() });
		const signals: Array<NodeJS.Signals> = [];

		const running = makeRunning(
			sessionFile,
			firstChild,
			{ timeoutSeconds: 1 },
			{
				timeoutWarnThreshold: 50,
			},
		);

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess(current, signal) {
						signals.push(signal);

						if (current.childProcess === firstChild) {
							writeSubagentExitSidecar(sessionFile, { type: "done" });
							firstChild.emit("exit", 0);

							return;
						}
					},
					async restartForTimeoutWrapUp(current) {
						await sleep(900);
						current.childProcess = wrapUpChild;
					},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: 200 },
			),
			8000,
			"surviving replacement escalation",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true, "a group that survives SIGTERM and SIGKILL must be recorded");
		// SIGTERM stops the first generation for its wrap-up; the replacement's spent budget gets SIGTERM, then SIGKILL.
		assert.deepEqual(signals, ["SIGTERM", "SIGTERM", "SIGKILL"]);
	});

	void it("summarizes a no-session failed exit from its stderr tail", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {}, { noSession: true });
		running.stderrTail = "orphan panic\n";

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 4);

		const result = await resultPromise;

		assert.equal(result.summary, "Background agent exited with code 4\n\norphan panic");
		assert.equal(result.summarySource, "runtime");
	});

	void it("summarizes a no-session clean exit from its stdout tail", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {}, { noSession: true });
		running.stdoutTail = "headless answer\n";

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 0);

		const result = await resultPromise;

		assert.equal(result.summary, "headless answer");
		assert.equal(result.summarySource, "subagent");
	});

	void it("summarizes a no-session non-zero exit without tails as a plain code", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {}, { noSession: true });

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
		);

		child.emit("exit", 5);

		const result = await resultPromise;

		assert.equal(result.summary, "Background agent exited with code 5");
		assert.equal(result.summarySource, "runtime");
	});

	void it("falls back to killing the child directly when abort cannot signal the group", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		// No such process group exists, so the group signal throws ESRCH.
		Object.defineProperty(child, "pid", { value: 999_999_999 });
		const directKills: NodeJS.Signals[] = [];
		child.kill = (signal?: NodeJS.Signals) => {
			directKills.push(signal ?? "SIGTERM");

			return true;
		};

		const running = makeRunning(sessionFile, child, {});
		const controller = new AbortController();

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess() {},
			},
			controller.signal,
		);

		controller.abort();
		await sleep(50);
		assert.deepEqual(directKills, ["SIGTERM"], "a failed group signal must fall back to a direct child kill");

		child.emit("exit", 0);
		await resultPromise;
	});

	void it("reports the provider error a child recorded in its exit sidecar", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{ cleanupNoSessionSessionFile() {}, terminateBackgroundChildProcess() {} },
			new AbortController().signal,
		);

		writeSubagentExitSidecar(sessionFile, { type: "error", errorMessage: "429 rate limited" });
		child.emit("exit", 0);

		const result = await resultPromise;

		assert.equal(result.errorMessage, "429 rate limited");
		assert.equal(result.exitCode, 1, "a child that recorded an error never counts as a clean exit");
	});

	void it("names the session in a cancellation unless the child had none", () => {
		const sessionFile = makeSession();
		const withSession = buildBackgroundCancellationResult(makeRunning(sessionFile, new ChildProcess(), {}));

		assert.equal(withSession.sessionFile, sessionFile);
		assert.equal(withSession.error, "cancelled");
		assert.equal(withSession.exitCode, 1);

		const noSession = buildBackgroundCancellationResult(
			makeRunning(sessionFile, new ChildProcess(), {}, { noSession: true }),
		);

		assert.equal(noSession.sessionFile, undefined);
		assert.equal(noSession.error, "cancelled");
	});

	void it("reports whole elapsed seconds since the launch in cancellation and wrap-up failure results", () => {
		mock.timers.enable({ apis: ["Date"], now: 1_000_000 });

		try {
			const running = makeRunning(makeSession(), new ChildProcess(), {}, { startTime: 1_000_000 - 90_900 });

			assert.equal(buildBackgroundCancellationResult(running).elapsed, 90);
			assert.equal(buildBackgroundWrapUpStartupFailure(running, "no capacity").elapsed, 90);
		} finally {
			mock.timers.reset();
		}
	});
});
