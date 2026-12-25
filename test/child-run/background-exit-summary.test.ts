import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mock } from "node:test";
import { cancelledResult, wrapUpStartupFailureResult } from "../../src/child-run/watch/run-result.ts";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import { signalChildGroup } from "../../src/process/process-group-stop.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";
import { ChildWithPid } from "../support/child-with-pid.ts";
import { FAKE_GROUP_PID, GROUP_NEVER_ENDS, PS_IS_MISSING } from "../support/fake-process-group.ts";
import { mockWatchClock } from "../support/watch-clock.ts";

const dirs: string[] = [];

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(
	sessionFile: string,
	childProcess: ChildProcess,
	timeoutBudget: Partial<NonNullable<RunningSubagent["timeoutBudget"]>> = {},
	overrides: Partial<RunningSubagent> = {},
) {
	const runningSubagent: RunningSubagent = {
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

	return runningSubagent;
}

class KillCountingChild extends ChildWithPid {
	readonly kills: Array<NodeJS.Signals | number | undefined> = [];

	override kill(signal?: NodeJS.Signals | number) {
		this.kills.push(signal);

		return true;
	}
}

interface OutputCase {
	ending: string;
	exitCode: number;
	stdoutTail?: string;
	stderrTail?: string;
	noSession?: boolean;
	summary: string;
	summarySource: "runtime" | "subagent";
}

const OUTPUT_CASES: OutputCase[] = [
	{
		ending: "a failed exit from its stderr tail",
		exitCode: 3,
		stderrTail: "boom: disk full\n",
		summary: "Background agent exited with code 3\n\nboom: disk full",
		summarySource: "runtime",
	},
	{
		ending: "a clean exit from its stdout tail",
		exitCode: 0,
		stdoutTail: "  streamed answer  \n",
		summary: "streamed answer",
		summarySource: "subagent",
	},
	{
		ending: "a silent clean exit as without output",
		exitCode: 0,
		summary: "Background agent exited without output",
		summarySource: "runtime",
	},
	{
		ending: "a failed exit without stderr as a plain code, not its stdout",
		exitCode: 2,
		stdoutTail: "half an answer\n",
		summary: "Background agent exited with code 2",
		summarySource: "runtime",
	},
	{
		ending: "a no-session failed exit from its stderr tail",
		exitCode: 4,
		stderrTail: "orphan panic\n",
		noSession: true,
		summary: "Background agent exited with code 4\n\norphan panic",
		summarySource: "runtime",
	},
	{
		ending: "a no-session clean exit from its stdout tail",
		exitCode: 0,
		stdoutTail: "headless answer\n",
		noSession: true,
		summary: "headless answer",
		summarySource: "subagent",
	},
	{
		ending: "a no-session failed exit from its stdout tail, the only output it leaves",
		exitCode: 5,
		stdoutTail: "headless answer\n",
		noSession: true,
		summary: "headless answer",
		summarySource: "subagent",
	},
];

void describe("background exit summary", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	for (const { ending, exitCode, summary, summarySource, ...output } of OUTPUT_CASES) {
		void it(`summarizes ${ending} when no transcript report exists`, async () => {
			const child = new ChildProcess();

			const watching = watchBackgroundSubagentWithRuntime(
				makeRunning(makeSession(), child, {}, output),
				{
					restartForTimeoutWrapUp: refuseWrapUpRestart,
					terminateBackgroundChildProcess() {},
				},
				new AbortController().signal,
			);

			child.emit("exit", exitCode);
			const result = await watching;

			assert.equal(result.exitCode, exitCode);
			assert.equal(result.summary, summary);
			assert.equal(result.summarySource, summarySource);
		});
	}

	void it("carries no-session and block-resume verdicts into a restart reserve timeout", async (t) => {
		const clock = mockWatchClock(t);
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

		const result = await clock.settle(
			watchBackgroundSubagentWithRuntime(
				running,
				{
					terminateBackgroundChildProcess(current, signal) {
						signals.push(signal);

						if (current.childProcess === firstChild) {
							firstChild.emit("exit", 0);

							return;
						}

						wrapUpChild.emit("exit", signal === "SIGKILL" ? 137 : 143);
					},
					async restartForTimeoutWrapUp(current, restartSignal) {
						await once(restartSignal, "abort");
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

	void it("records the kill failure when a timed-out replacement group survives escalation", async (t) => {
		const clock = mockWatchClock(t);
		const sessionFile = makeSession();
		const firstChild = new ChildProcess();
		const wrapUpChild = new ChildWithPid(FAKE_GROUP_PID);
		const signals: Array<NodeJS.Signals> = [];

		const running = makeRunning(
			sessionFile,
			firstChild,
			{ timeoutSeconds: 1 },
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
					},
					async restartForTimeoutWrapUp(current, restartSignal) {
						await once(restartSignal, "abort");
						current.childProcess = wrapUpChild;
					},
				},
				new AbortController().signal,
				{ timeoutKillEscalationMs: 200, processProbe: GROUP_NEVER_ENDS, readProcessTable: PS_IS_MISSING },
			),
			8000,
			"surviving replacement escalation",
		);

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timeoutKillFailed, true, "a group that survives SIGTERM and SIGKILL must be recorded");
		assert.deepEqual(signals, ["SIGTERM", "SIGTERM", "SIGKILL"]);
	});

	void it("falls back to killing the child directly when abort cannot signal the group", async () => {
		const sessionFile = makeSession();
		const child = new KillCountingChild(999_999_999);

		const running = makeRunning(sessionFile, child, {});
		const controller = new AbortController();

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess: signalChildGroup,
			},
			controller.signal,
		);

		controller.abort();
		assert.deepEqual(child.kills, ["SIGTERM"], "a failed group signal must fall back to a direct child kill");

		child.emit("exit", 0);
		await resultPromise;
	});

	void it("reports the provider error a child recorded in its exit sidecar", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, {});

		const resultPromise = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				terminateBackgroundChildProcess() {},
			},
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
		const withSession = cancelledResult(makeRunning(sessionFile, new ChildProcess(), {}));

		assert.equal(withSession.sessionFile, sessionFile);
		assert.equal(withSession.error, "cancelled");
		assert.equal(withSession.exitCode, 1);

		const noSession = cancelledResult(makeRunning(sessionFile, new ChildProcess(), {}, { noSession: true }));

		assert.equal(noSession.sessionFile, undefined);
		assert.equal(noSession.error, "cancelled");
	});

	void it("reports whole elapsed seconds since the launch in cancellation and wrap-up failure results", () => {
		mock.timers.enable({ apis: ["Date"], now: 1_000_000 });

		try {
			const running = makeRunning(makeSession(), new ChildProcess(), {}, { startTime: 1_000_000 - 90_900 });

			assert.equal(cancelledResult(running).elapsed, 90);
			assert.equal(wrapUpStartupFailureResult(running, "no capacity").elapsed, 90);
		} finally {
			mock.timers.reset();
		}
	});
});
