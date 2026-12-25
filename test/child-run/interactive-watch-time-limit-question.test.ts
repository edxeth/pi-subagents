import { refuseWrapUpRestart } from "../support/wrap-up-restart.ts";
import { waitForInteractiveExit } from "../../src/child-run/watch/interactive-exit-wait.ts";
import { watchSubagentWithRuntime, type InteractiveWatchRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { clearSubagentExitSidecar, writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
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

function makeSession() {
	const dir = createTestDir();
	dirs.push(dir);

	return createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
}

function makeRunning(sessionFile: string, overrides: Partial<RunningSubagent>) {
	const runningSubagent: RunningSubagent = {
		id: "pane-child",
		name: "pane-child",
		task: "Import the tables",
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

function closeWritesQuestion(sessionFile: string, overrides: Partial<InteractiveWatchRuntime> = {}) {
	let closes = 0;

	const runtime: InteractiveWatchRuntime = {
		restartForTimeoutWrapUp: refuseWrapUpRestart,
		cleanupNoSessionSessionFile() {},
		async closeRunningSurface() {
			closes += 1;

			if (closes === 1)
				writeSubagentExitSidecar(sessionFile, { type: "ping", name: "pane-child", message: "v1 or v2?" });
		},
		waitForExit: (surface, signal, options) =>
			waitForInteractiveExit(surface, signal, { ...options, pollForExit: () => new Promise(() => {}) }),
		...overrides,
	};

	return runtime;
}

void describe("a time limit that closes a held pane (ADR 0006 row 3)", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	for (const budget of [{ timeoutSeconds: 1 }, { idleTimeoutSeconds: 1 }] as const) {
		const kind = "timeoutSeconds" in budget ? "timeout" : "idle-timeout";

		void it(`reports the ${kind} that closed a held pane, not the question its shutdown wrote`, async () => {
			const sessionFile = makeSession();
			const running = makeRunning(sessionFile, { startTime: Date.now() - 5000, timeoutBudget: budget });

			const result = await settleWithin(
				watchSubagentWithRuntime(running, closeWritesQuestion(sessionFile), new AbortController().signal),
				5000,
				kind,
			);

			assert.deepEqual(running.timeoutExpiry, { kind, seconds: 1 }, "the parent's own clock closed the pane");
			assert.equal(result.timedOut, kind);
			assert.equal(result.ping, undefined);
			assert.notEqual(result.exitCode, 0);
			assert.equal(readSubagentTimeoutSidecar(sessionFile)?.kind, kind);
		});
	}

	void it("runs the wrap-up when the question was written by the shutdown the wrap-up window caused", async () => {
		const sessionFile = makeSession();

		const running = makeRunning(sessionFile, {
			startTime: Date.now() - 6000,
			timeoutBudget: { timeoutSeconds: 10 },
			timeoutWarnThreshold: 50,
		});

		let restarts = 0;
		let generation = 0;

		const result = await settleWithin(
			watchSubagentWithRuntime(
				running,
				closeWritesQuestion(sessionFile, {
					async restartForTimeoutWrapUp(current: RunningSubagent) {
						restarts += 1;
						current.surface = "wrap-up-surface";
						clearSubagentExitSidecar(sessionFile);
					},
					waitForExit: (surface, signal, options) => {
						generation += 1;

						if (generation > 1) return Promise.resolve({ reason: "done", exitCode: 0 });

						return waitForInteractiveExit(surface, signal, { ...options, pollForExit: () => new Promise(() => {}) });
					},
				}),
				new AbortController().signal,
			),
			5000,
			"wrap-up",
		);

		assert.equal(restarts, 1, "the question written on the parent's close must not skip the wrap-up");
		assert.deepEqual(result.timeoutWrapUp, { kind: "timeout", seconds: 10, threshold: 50 });
		assert.equal(result.ping, undefined);
	});
});
