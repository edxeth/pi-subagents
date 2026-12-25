import { ChildProcess } from "node:child_process";
import { mock } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../watch/background-watch.ts";
import { signalChildGroup as terminateBackgroundChildProcess } from "../../../process/process-group-stop.ts";
import { restartSubagentForTimeoutWrapUp } from "../timeout-wrap-up.ts";
import type { PersistedSubagentLaunchMetadata } from "../../../session/session-files.ts";
import type { RunningSubagent } from "../../../types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	rmSync,
	writeFileSync,
} from "../../../../test/support/index.ts";

const HARD_BUDGET_S = 10;

const ELAPSED_AT_WRAP_UP_MS = 8000;

const PAST_DEADLINE_MS = 3000;

const savedPiCommand = process.env.PI_SUBAGENT_PI_COMMAND;

const dirs: string[] = [];

function makeMetadata(dir: string) {
	const persistedSubagentLaunchMetadata: PersistedSubagentLaunchMetadata = {
		version: 1,
		timestamp: new Date().toISOString(),
		name: "failed-spawn-child",
		mode: "background",
		sessionMode: "fork",
		autoExit: true,
		parentClosePolicy: "terminate",
		async: true,
		denyTools: [],
		spawnBudget: 0,
		noContextFiles: true,
		boundarySystemPrompt: true,
		noSession: true,
		agentConfigDir: dir,
		cwd: dir,
	};

	return persistedSubagentLaunchMetadata;
}

interface FailedStartHooks {
	clockAdvanceMs: number;
	onReplacement?: (replacement: ChildProcess, parentAbort: AbortController) => void;
}

function watchFailedWrapUpStart(hooks: FailedStartHooks) {
	const dir = createTestDir();
	dirs.push(dir);
	process.env.PI_SUBAGENT_PI_COMMAND = join(dir, "missing-pi");
	mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
	const sessionFile = join(dir, "child.jsonl");
	writeFileSync(sessionFile, `${JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir })}\n`);
	const first = new ChildProcess();
	let current: ChildProcess | undefined = first;
	const controller = new AbortController();
	let restarts = 0;

	const running: RunningSubagent = {
		id: "failed-spawn-child",
		name: "failed-spawn-child",
		task: "Report after the interruption",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		noSession: true,
		startTime: Date.now() - ELAPSED_AT_WRAP_UP_MS,
		sessionFile,
		abortController: controller,
		timeoutBudget: { timeoutSeconds: HARD_BUDGET_S },
		timeoutWarnThreshold: 80,
		timeoutWrapUp: { kind: "timeout", seconds: HARD_BUDGET_S, threshold: 80 },
		launchMetadata: makeMetadata(dir),
		get childProcess() {
			return current;
		},
		set childProcess(replacement: ChildProcess | undefined) {
			current = replacement;

			if (replacement && replacement !== first) hooks.onReplacement?.(replacement, controller);
		},
	};

	const watching = watchBackgroundSubagentWithRuntime(
		running,
		{
			cleanupNoSessionSessionFile() {},
			terminateBackgroundChildProcess,
			async restartForTimeoutWrapUp(subagent, signal) {
				restarts += 1;

				try {
					await restartSubagentForTimeoutWrapUp(subagent, { getShellReadyDelayMs: () => 0 }, signal);
				} finally {
					mock.timers.tick(hooks.clockAdvanceMs);
				}
			},
		},
		controller.signal,
		{ timeoutKillEscalationMs: 10 },
	);

	first.emit("exit", 0);

	return {
		restarts: () => restarts,
		replacement: () => current,
		settle: async () => {
			const result = await watching;
			await new Promise((resolve) => setImmediate(resolve));
			await new Promise((resolve) => setImmediate(resolve));

			return result;
		},
	};
}

void describe("wrap-up replacement whose spawn fails", () => {
	afterEach(() => {
		mock.restoreAll();
		mock.timers.reset();

		if (savedPiCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = savedPiCommand;

		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("reports the failed start when it happens before the hard deadline", async () => {
		const watch = watchFailedWrapUpStart({ clockAdvanceMs: 0 });
		const result = await watch.settle();

		assert.match(result.error ?? "", /spawn .* ENOENT/);
		assert.equal(result.exitCode, 1);
		assert.equal(result.timedOut, undefined);
		assert.equal(result.timeoutKillFailed, undefined);
		assert.equal(watch.restarts(), 1, "a second replacement was started");
	});

	void it("keeps the timeout verdict, and observes the spawn error, when startup crosses the hard deadline", async () => {
		const watch = watchFailedWrapUpStart({ clockAdvanceMs: PAST_DEADLINE_MS });
		const result = await watch.settle();

		assert.equal(result.timedOut, "timeout");
		assert.equal(result.timedOutAfter, HARD_BUDGET_S);
		assert.equal(result.summary, "The report-only continuation could not start before the original hard deadline.");
		assert.equal(watch.restarts(), 1);
		assert.equal(watch.replacement()?.listenerCount("error"), 0, "the launcher left a listener on the failed child");
	});

	void it("keeps the cancellation verdict, and observes the spawn error, when the parent aborts as the spawn fails", async () => {
		const watch = watchFailedWrapUpStart({
			clockAdvanceMs: 0,
			onReplacement: (_replacement, parentAbort) => parentAbort.abort(),
		});

		const result = await watch.settle();

		assert.equal(result.error, "cancelled");
		assert.equal(result.timeoutKillFailed, undefined);
		assert.equal(watch.restarts(), 1);
	});

	void it("leaves a listener its caller attached on the failed child, and still delivers the error to it", async () => {
		const heard: Error[] = [];
		const callerListener = (error: Error) => heard.push(error);

		const watch = watchFailedWrapUpStart({
			clockAdvanceMs: PAST_DEADLINE_MS,
			onReplacement: (replacement) => replacement.on("error", callerListener),
		});

		const result = await watch.settle();

		assert.equal(result.timedOut, "timeout");
		assert.equal(heard.length, 1);
		assert.match(heard[0]?.message ?? "", /spawn .* ENOENT/);
		assert.deepEqual(watch.replacement()?.listeners("error"), [callerListener]);
	});
});
