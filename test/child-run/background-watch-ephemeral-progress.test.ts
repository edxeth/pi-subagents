import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterEach, assert, createTestDir, describe, it, rmSync } from "../support/index.ts";
import {
	watchBackgroundSubagentWithRuntime,
	type BackgroundWatchRuntime,
} from "../../src/child-run/watch/background-watch.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";

const dirs: string[] = [];

function makeRunning(sessionFile: string, child: ChildProcess, idleTimeoutSeconds: number) {
	const runningSubagent: RunningSubagent = {
		id: "ephemeral-timeout-child",
		name: "ephemeral-timeout-child",
		task: "Complete nested tool work",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		timeoutBudget: { idleTimeoutSeconds },
		noSession: true,
		childProcess: child,
	};

	return runningSubagent;
}

function makeRuntime(child: ChildProcess, sessionFile: string, signals: NodeJS.Signals[]) {
	const backgroundWatchRuntime: BackgroundWatchRuntime = {
		restartForTimeoutWrapUp: refuseWrapUpRestart,
		cleanupNoSessionSessionFile() {},
		terminateBackgroundChildProcess(_running, signal) {
			signals.push(signal);

			if (signal !== "SIGTERM") return;
			writeSubagentExitSidecar(sessionFile, { type: "done" });
			child.emit("exit", 0);
		},
	};

	return backgroundWatchRuntime;
}

function settleWithin<T>(promise: Promise<T>, ms: number) {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`watcher did not settle within ${ms}ms`)), ms);
			timer.unref?.();
		}),
	]);
}

void describe("background watcher progress without a session transcript", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("counts nested completions while a no-session script runs, then expires on silence", async () => {
		const dir = createTestDir();
		dirs.push(dir);
		const sessionFile = join(dir, "ephemeral-child.jsonl");
		assert.equal(existsSync(sessionFile), false, "standalone no-session children have no JSONL transcript");
		const child = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(sessionFile, child, 2);
		const startedAt = Date.now();
		const nestedWorkRunsForMs = 2_600;
		let completedCalls = 0;

		const nestedCalls = setInterval(() => {
			completedCalls += 1;
			writeSubagentProgressSidecar(sessionFile, `ephemeral:${completedCalls}`);
		}, 300);

		const stopNestedWork = setTimeout(() => clearInterval(nestedCalls), nestedWorkRunsForMs);

		let result: Awaited<ReturnType<typeof watchBackgroundSubagentWithRuntime>>;

		try {
			result = await settleWithin(
				watchBackgroundSubagentWithRuntime(
					running,
					makeRuntime(child, sessionFile, signals),
					new AbortController().signal,
				),
				8_000,
			);
		} finally {
			clearInterval(nestedCalls);
			clearTimeout(stopNestedWork);
		}

		assert.equal(result.timedOut, "idle-timeout", "silence after nested work still spends the idle budget");
		assert.ok(Date.now() - startedAt >= nestedWorkRunsForMs, "the child stays alive while nested calls complete");
		assert.deepEqual(signals, ["SIGTERM"]);
	});

	void it("does not extend a no-session idle budget without a nested completion stamp", async () => {
		const dir = createTestDir();
		dirs.push(dir);
		const sessionFile = join(dir, "hung-child.jsonl");
		assert.equal(existsSync(sessionFile), false, "the hung standalone child has no JSONL transcript");
		const child = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(sessionFile, child, 1);

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				makeRuntime(child, sessionFile, signals),
				new AbortController().signal,
			),
			4_000,
		);

		assert.equal(result.timedOut, "idle-timeout");
		assert.deepEqual(signals, ["SIGTERM"], "an unfinished nested call has not stamped progress");
	});
});
