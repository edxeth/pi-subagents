import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { ChildProcess } from "node:child_process";
import {
	type BackgroundWatchRuntime,
	watchBackgroundSubagentWithRuntime,
} from "../../src/child-run/watch/background-watch.ts";
import { readAnswerWaitSidecar, writeAnswerWaitSidecar } from "../../src/messaging/questions/answer-wait-sidecar.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

const dirs: string[] = [];

const WATCH_SETTLE_MS = 10_000;

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(sessionFile: string, child: ChildProcess, idleTimeoutSeconds: number) {
	const runningSubagent: RunningSubagent = {
		id: "waiting-child",
		name: "waiting-child",
		task: "Ask, then wait for the answer",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		timeoutBudget: { idleTimeoutSeconds },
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

function settleWithin<T>(promise: Promise<T>, label: string) {
	return Promise.race([
		promise,
		new Promise<never>((_resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`watcher did not settle within ${WATCH_SETTLE_MS}ms: ${label}`)),
				WATCH_SETTLE_MS,
			);

			timer.unref?.();
		}),
	]);
}

void describe("background watcher idle clock during a declared wait", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("counts a declared wait for the parent's answer as progress until its deadline, then idle again", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(sessionFile, child, 1);
		const waitSeconds = 3;
		writeAnswerWaitSidecar(sessionFile, {
			questionId: "m-1a2b3c4d",
			deadlineAt: running.startTime + waitSeconds * 1000,
			runStartedAt: running.startTime,
		});

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				makeRuntime(child, sessionFile, signals),
				new AbortController().signal,
			),
			"declared wait then silence",
		);

		assert.equal(result.timedOut, "idle-timeout", "silence after the declared deadline still spends the idle budget");
		assert.ok(
			Date.now() - running.startTime >= (waitSeconds + 1) * 1000,
			`stopped after ${Date.now() - running.startTime}ms, inside the declared wait or its idle grace`,
		);
	});

	void it("discards the declaration a stopped run left behind, so no later run inherits it", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const running = makeRunning(sessionFile, child, 60);
		writeAnswerWaitSidecar(sessionFile, {
			questionId: "m-1a2b3c4d",
			deadlineAt: running.startTime + 600_000,
			runStartedAt: running.startTime,
		});
		writeSubagentExitSidecar(sessionFile, { type: "done" });

		const watch = settleWithin(
			watchBackgroundSubagentWithRuntime(running, makeRuntime(child, sessionFile, []), new AbortController().signal),
			"exit with a declaration left behind",
		);

		child.emit("exit", 0);
		const result = await watch;

		assert.equal(result.timedOut, undefined);
		assert.equal(readAnswerWaitSidecar(sessionFile), undefined, "the record ended with the run");
	});

	void it("does not credit a wait that an earlier run of the session declared", async () => {
		const sessionFile = makeSession();
		const child = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		const running = makeRunning(sessionFile, child, 1);
		writeAnswerWaitSidecar(sessionFile, {
			questionId: "m-1a2b3c4d",
			deadlineAt: running.startTime + 60_000,
			runStartedAt: running.startTime - 30_000,
		});

		const result = await settleWithin(
			watchBackgroundSubagentWithRuntime(
				running,
				makeRuntime(child, sessionFile, signals),
				new AbortController().signal,
			),
			"stale declared wait",
		);

		assert.equal(result.timedOut, "idle-timeout");
		assert.ok(Date.now() - running.startTime < 3000, `stopped after ${Date.now() - running.startTime}ms`);
	});
});
