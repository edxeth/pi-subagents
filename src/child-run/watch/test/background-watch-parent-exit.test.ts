import { refuseWrapUpRestart } from "../../../../test/support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mock } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import type { ProcessProbe } from "../../../process/process-group-liveness.ts";
import { shutdownSubagentsForParentExitWithRuntime } from "../../shutdown.ts";
import { removeEphemeralSession } from "../../../session/ephemeral-session.ts";
import type { RunningSubagent, SubagentResult } from "../../../types.ts";
import {
	afterEach,
	assert,
	createSessionFile,
	createTestDir,
	describe,
	it,
	rmSync,
} from "../../../../test/support/index.ts";

class LiveChild extends ChildProcess {
	override readonly pid = 42_424_243;
}

const groupAlive: ProcessProbe = { platform: "linux", kill: () => true };

const TIMEOUT_SECONDS = 50;

const dirs: string[] = [];

function exitParent(running: RunningSubagent) {
	return shutdownSubagentsForParentExitWithRuntime({
		runningSubagents: new Map([[running.id, running]]),
		completedSubagentResults: new Map(),
		parentCloseEscalationMs: 1000,
		updateWidget() {},
		closeRunningSurface: () => Promise.resolve(),
	});
}

function continuingChild(dir: string, child: ChildProcess, overrides: Partial<RunningSubagent> = {}) {
	const running: RunningSubagent = {
		id: "continuing-background",
		name: "continuing-background",
		task: "Keep working after the parent exits",
		mode: "background",
		executionState: "running",
		deliveryState: "awaited",
		parentClosePolicy: "continue",
		async: true,
		startTime: Date.now(),
		timeoutBudget: { timeoutSeconds: TIMEOUT_SECONDS },
		sessionFile: createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]),
		childProcess: child,
		...overrides,
	};

	return running;
}

async function advanceClock(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 250) {
		mock.timers.tick(250);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

void describe("background watch at parent exit", () => {
	afterEach(() => {
		mock.timers.reset();

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("lets go of a continue child at parent exit: stops polling and never enforces its timeout", async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
		const dir = createTestDir();
		dirs.push(dir);
		const child = new LiveChild();
		const signals: NodeJS.Signals[] = [];
		let polls = 0;

		const running = continuingChild(dir, child);

		let settled: SubagentResult | undefined;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess: (_running, signal) => {
					signals.push(signal);
				},
			},
			new AbortController().signal,
			{ processProbe: groupAlive, onPoll: () => polls++ },
		).then((result) => {
			settled = result;

			return result;
		});

		await advanceClock(5000);
		assert.ok(polls > 0, "the watch polled while the parent ran");

		await exitParent(running);

		const pollsAtExit = polls;
		await advanceClock((TIMEOUT_SECONDS + 10) * 1000);

		assert.deepEqual(signals, [], "the exited parent enforced the continue child's timeout");
		assert.equal(polls, pollsAtExit, "the watch kept polling after the parent exited");
		assert.ok(settled, "the watch did not settle at parent exit");
		assert.equal(settled.error, undefined, "a detached continue child is not a failure");
		assert.equal(child.listenerCount("exit"), 0, "the detached watch left an exit listener on the child");
		await watching;
	});

	void it("settles at once when the parent exits during a wrap-up restart, and lets the restart finish starting, unwatched and unlimited", async () => {
		mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
		const dir = createTestDir();
		dirs.push(dir);
		const first = new ChildProcess();
		const replacement = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		let restartEntered!: () => void;
		const entered = new Promise<void>((resolve) => (restartEntered = resolve));
		let allowRestart!: () => void;
		const gate = new Promise<void>((resolve) => (allowRestart = resolve));

		const running = continuingChild(dir, first, {
			timeoutWrapUp: { kind: "timeout", seconds: TIMEOUT_SECONDS, threshold: 80 },
		});

		let settled: SubagentResult | undefined;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile() {},
				terminateBackgroundChildProcess: (_running, signal) => {
					signals.push(signal);
				},
				async restartForTimeoutWrapUp(current, restartSignal) {
					restartEntered();
					await gate;

					if (restartSignal.aborted) throw new Error("the restart was aborted");
					current.childProcess = replacement;
				},
			},
			new AbortController().signal,
			{ processProbe: groupAlive },
		).then((result) => {
			settled = result;

			return result;
		});

		first.emit("exit", 0);
		await entered;
		await exitParent(running);
		await advanceClock(250);

		assert.ok(settled, "the watch waited for the restart in flight instead of settling at parent exit");
		assert.equal(settled.error, undefined, "a detached continue child is not a failure");

		await advanceClock((TIMEOUT_SECONDS + 10) * 1000);
		allowRestart();
		await advanceClock(1000);

		assert.equal(running.childProcess, replacement, "the old deadline stopped the restart after the parent exited");
		assert.deepEqual(signals, [], "a replacement watch armed after the parent exited enforced the timeout");
		assert.equal(replacement.listenerCount("exit"), 0, "a replacement watch was armed after the parent exited");
		await watching;
	});

	void it("hands a no-session continue child's session file over at parent exit: kept while it runs, removed when it ends", async () => {
		const dir = createTestDir();
		dirs.push(dir);
		const child = new ChildProcess();
		const running = continuingChild(dir, child, { noSession: true, timeoutBudget: undefined });
		const inbox = `${running.sessionFile}.inbox`;
		mkdirSync(inbox);
		writeFileSync(join(dir, "unrelated.jsonl"), "");

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				restartForTimeoutWrapUp: refuseWrapUpRestart,
				cleanupNoSessionSessionFile: (current) => removeEphemeralSession(current.sessionFile),
				terminateBackgroundChildProcess() {},
			},
			new AbortController().signal,
			{ processProbe: groupAlive },
		);

		await exitParent(running);
		await watching;
		assert.equal(existsSync(running.sessionFile), true, "the session file of a still running child was removed");

		child.emit("exit", 0);

		assert.equal(existsSync(running.sessionFile), false, "the ended child's temporary session file was kept");
		assert.equal(existsSync(inbox), false, "the ended child's inbox was kept");
		assert.equal(existsSync(join(dir, "unrelated.jsonl")), true, "an unrelated file was removed");
	});
});
