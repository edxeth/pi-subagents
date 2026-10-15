import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import { terminateBackgroundChildProcess } from "../../src/runtime/shutdown.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { assert, createSessionFile, createTestDir, it, rmSync, writeExecutable } from "../support/index.ts";

const RUN_TIMEOUT_SECONDS = 20;

const WRAP_UP_THRESHOLD_PERCENT = 25;

const ELAPSED_BEFORE_WRAP_UP_MS = 5000;

const TEST_TIMEOUT_MS = 30_000;

const REPORT = "The report-only continuation finished its summary.";

void it(
	"returns a completed wrap-up report even when its child stays alive",
	{ timeout: TEST_TIMEOUT_MS },
	async () => {
		const dir = createTestDir();
		const sessionFile = createSessionFile(dir, [{ type: "session", version: 3, id: "child", cwd: dir }]);
		const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
		process.env.PI_SUBAGENT_PI_COMMAND = writeExecutable(
			dir,
			"lingering-pi.cjs",
			`#!/usr/bin/env node
const { appendFileSync, writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(`${sessionFile}.exit`)}, JSON.stringify({ type: "done", exitCode: 0 }));
  process.exit(0);
});
process.stdin.resume();
process.stdin.on("end", () => {
  appendFileSync(${JSON.stringify(sessionFile)}, JSON.stringify({ type: "message", id: "report", message: {
    role: "assistant", stopReason: "stop", content: [{ type: "text", text: ${JSON.stringify(REPORT)} }]
  } }) + "\\n");
});
setInterval(() => {}, 1000);
`,
		);
		const first = new ChildProcess();
		const controller = new AbortController();
		let replacement: ChildProcess | undefined;
		let replacementClosed: Promise<unknown> | undefined;
		let restarts = 0;

		const running: RunningSubagent = {
			id: "lingering-report",
			name: "lingering-report",
			task: "Return the interrupted run's report",
			mode: "background",
			executionState: "running",
			deliveryState: "detached",
			parentClosePolicy: "terminate",
			async: true,
			autoExit: false,
			startTime: Date.now() - ELAPSED_BEFORE_WRAP_UP_MS,
			sessionFile,
			childProcess: first,
			timeoutBudget: { timeoutSeconds: RUN_TIMEOUT_SECONDS },
			timeoutWarnThreshold: WRAP_UP_THRESHOLD_PERCENT,
			timeoutWrapUp: { kind: "timeout", seconds: RUN_TIMEOUT_SECONDS, threshold: WRAP_UP_THRESHOLD_PERCENT },
			launchMetadata: {
				version: 1,
				timestamp: new Date().toISOString(),
				name: "lingering-report",
				mode: "background",
				sessionMode: "fork",
				autoExit: false,
				parentClosePolicy: "terminate",
				async: true,
				denyTools: [],
				spawnBudget: 0,
				timeout: RUN_TIMEOUT_SECONDS,
				timeoutWarnThreshold: `${WRAP_UP_THRESHOLD_PERCENT}%`,
				noContextFiles: true,
				agentConfigDir: dir,
				cwd: dir,
			},
		};

		try {
			const watching = watchBackgroundSubagentWithRuntime(
				running,
				{
					cleanupNoSessionSessionFile() {},
					terminateBackgroundChildProcess,
					async restartForTimeoutWrapUp(current, signal) {
						restarts += 1;
						await restartSubagentForTimeoutWrapUp(current, { getShellReadyDelayMs: () => 0 }, signal);
						replacement = current.childProcess;
						assert.ok(replacement);
						// The test owns the wait even though the production launcher unrefs its child.
						replacement.ref();
						replacementClosed = once(replacement, "close");
					},
				},
				controller.signal,
			);

			// The original generation has exited; the real launcher starts its continuation.
			first.emit("exit", 0);
			const result = await watching;

			assert.equal(restarts, 1);
			assert.equal(result.summary, REPORT);
			assert.equal(result.timedOut, undefined, "a finished report must not be held until the hard deadline");
			assert.equal(result.exitCode, 0);
			assert.deepEqual(result.timeoutWrapUp, {
				kind: "timeout",
				seconds: RUN_TIMEOUT_SECONDS,
				threshold: WRAP_UP_THRESHOLD_PERCENT,
			});
		} finally {
			controller.abort();

			if (replacement && replacement.exitCode === null && replacement.signalCode === null) replacement.kill("SIGKILL");

			await replacementClosed;

			if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
			else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;

			rmSync(dir, { recursive: true, force: true });
		}
	},
);
