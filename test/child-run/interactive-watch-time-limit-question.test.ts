import { waitForInteractiveExit } from "../../src/child-run/watch/interactive-exit-wait.ts";
import { watchSubagentWithRuntime, type InteractiveWatchRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import { writeSubagentExitSidecar } from "../../src/session/exit-sidecar.ts";
import { readSubagentTimeoutSidecar } from "../../src/child-run/timeout/timeout-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createSessionFile, createTestDir, describe, it, rmSync } from "../support/index.ts";

const dirs: string[] = [];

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

function closeWritesQuestion(sessionFile: string) {
	let closes = 0;

	const runtime: InteractiveWatchRuntime = {
		async closeRunningSurface() {
			closes += 1;

			if (closes === 1)
				writeSubagentExitSidecar(sessionFile, { type: "ping", name: "pane-child", message: "v1 or v2?" });
		},
		waitForExit: (surface, signal, options) =>
			waitForInteractiveExit(surface, signal, { ...options, pollForExit: () => new Promise(() => {}) }),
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

			const result = await watchSubagentWithRuntime(
				running,
				closeWritesQuestion(sessionFile),
				new AbortController().signal,
			);

			assert.deepEqual(running.timeoutExpiry, { kind, seconds: 1 }, "the parent's own clock closed the pane");
			assert.equal(result.timedOut, kind);
			assert.equal(result.ping, undefined);
			assert.notEqual(result.exitCode, 0);
			assert.equal(readSubagentTimeoutSidecar(sessionFile)?.kind, kind);
		});
	}
});
