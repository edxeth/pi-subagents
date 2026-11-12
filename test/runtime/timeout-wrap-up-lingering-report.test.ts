import { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { watchBackgroundSubagentWithRuntime } from "../../src/runtime/background-watch.ts";
import type { ProcessProbe } from "../../src/runtime/process-group-liveness.ts";
import { terminateBackgroundChildProcess } from "../../src/runtime/shutdown.ts";
import { restartSubagentForTimeoutWrapUp } from "../../src/runtime/timeout-wrap-up.ts";
import type { BackgroundChildProcess, RunningSubagent, SubagentResult } from "../../src/types.ts";
import {
	assert,
	createSessionFile,
	createTestDir,
	it,
	rmSync,
	writeExecutable,
	writeFileSync,
} from "../support/index.ts";

const RUN_TIMEOUT_SECONDS = 20;

const WRAP_UP_THRESHOLD_PERCENT = 25;

const ELAPSED_BEFORE_WRAP_UP_MS = 5000;

const TEST_TIMEOUT_MS = 30_000;

const REPORT = "The report-only continuation finished its summary.";

const REAP_NOTICE = "The caller's watcher sent SIGTERM after the child's final report stayed unchanged.";

/** What the interrupted generation said last: a coordinator that answered one report and holds for the next. */
const INTERRUPTED_TEXT = "Got the report from A; waiting for B.";

/**
 * Watcher polls of the continuation's group that a starting continuation must
 * survive. A stable report is reaped on the second or third poll after it is
 * first seen (1 s grace at a 1 s poll), so five polls leave margin.
 */
const STARTUP_POLLS = 5;

/** The transcript of the interrupted generation: launched at the header, its last message is assistant text. */
const INTERRUPTED_TRANSCRIPT = [
	{ type: "session", version: 3, id: "child", cwd: "." },
	{ type: "message", id: "task", message: { role: "user", content: [{ type: "text", text: "Coordinate A and B." }] } },
	{
		type: "message",
		id: "interim",
		message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: INTERRUPTED_TEXT }] },
	},
];

/** Entries in the transcript before the interrupted generation started: the session header. */
const INTERRUPTED_LAUNCH_ENTRY_COUNT = 1;

function makeRunning(dir: string, sessionFile: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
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
		childProcess: new ChildProcess(),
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
		...overrides,
	};
}

/**
 * A continuation that writes nothing to the transcript and no run-open marker
 * until the test creates `gateFile` (a Pi still loading its extensions), then
 * reports and stays alive. On SIGTERM it publishes `done`, as the child
 * extension does, and exits.
 */
function writeGatedContinuation(dir: string, sessionFile: string, gateFile: string): string {
	return writeExecutable(
		dir,
		"gated-pi.cjs",
		`#!/usr/bin/env node
const { appendFileSync, existsSync, writeFileSync } = require("node:fs");
process.on("SIGTERM", () => {
  writeFileSync(${JSON.stringify(`${sessionFile}.exit`)}, JSON.stringify({ type: "done", exitCode: 0 }));
  process.exit(0);
});
process.stdin.resume();
const startup = setInterval(() => {
  if (!existsSync(${JSON.stringify(gateFile)})) return;
  clearInterval(startup);
  appendFileSync(${JSON.stringify(sessionFile)}, JSON.stringify({ type: "message", id: "report", message: {
    role: "assistant", stopReason: "stop", content: [{ type: "text", text: ${JSON.stringify(REPORT)} }]
  } }) + "\\n");
}, 20);
setInterval(() => {}, 1000);
`,
	);
}

async function waitUntil(condition: () => boolean, what: string): Promise<void> {
	const giveUpAt = Date.now() + TEST_TIMEOUT_MS;

	while (!condition()) {
		if (Date.now() > giveUpAt) throw new Error(`Timed out waiting for ${what}.`);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Polls a condition the watcher changes.
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
}

/** What a wrap-up watch observed of its continuation. */
interface WrapUpWatchState {
	replacement?: BackgroundChildProcess;
	replacementClosed?: Promise<unknown>;
	restarts: number;
	/** The watcher's liveness probes of the continuation's group: one per poll. */
	polls: number;
	settled: boolean;
}

/**
 * Watches `running` with the real watcher and the real wrap-up launcher, whose
 * continuation is the executable at `piCommand`. The interrupted generation
 * has already exited when the watch starts.
 */
function watchWrapUp(running: RunningSubagent, piCommand: string) {
	const originalCommand = process.env.PI_SUBAGENT_PI_COMMAND;
	process.env.PI_SUBAGENT_PI_COMMAND = piCommand;

	const controller = new AbortController();
	const signals: NodeJS.Signals[] = [];
	const signalledAt: number[] = [];
	const state: WrapUpWatchState = { restarts: 0, polls: 0, settled: false };

	const processProbe: ProcessProbe = {
		platform: process.platform,
		kill(pid, signal) {
			if (signal === 0 && state.replacement?.pid !== undefined && pid === -state.replacement.pid) state.polls += 1;

			return process.kill(pid, signal);
		},
	};

	const first = running.childProcess;

	assert.ok(first);

	const watching: Promise<SubagentResult> = watchBackgroundSubagentWithRuntime(
		running,
		{
			cleanupNoSessionSessionFile() {},
			terminateBackgroundChildProcess(current, signal) {
				signals.push(signal);
				signalledAt.push(Date.now());
				terminateBackgroundChildProcess(current, signal);
			},
			async restartForTimeoutWrapUp(current, signal) {
				state.restarts += 1;
				await restartSubagentForTimeoutWrapUp(current, { getShellReadyDelayMs: () => 0 }, signal);
				const replacement = current.childProcess;
				assert.ok(replacement);
				// The test owns the wait even though the production launcher unrefs its child.
				replacement.ref();
				state.replacement = replacement;
				state.replacementClosed = once(replacement, "close");
			},
		},
		controller.signal,
		{ processProbe },
	);

	const markSettled = () => {
		state.settled = true;
	};

	void watching.then(markSettled, markSettled);

	// The original generation has exited; the real launcher starts its continuation.
	first.emit("exit", 0);

	const stop = async () => {
		controller.abort();
		const { replacement } = state;

		if (replacement && replacement.exitCode === null && replacement.signalCode === null) replacement.kill("SIGKILL");

		await state.replacementClosed;

		if (originalCommand === undefined) delete process.env.PI_SUBAGENT_PI_COMMAND;
		else process.env.PI_SUBAGENT_PI_COMMAND = originalCommand;
	};

	return { watching, signals, signalledAt, state, stop };
}

void it(
	"returns a completed wrap-up report even when its child stays alive",
	{ timeout: TEST_TIMEOUT_MS },
	async () => {
		const dir = createTestDir();
		const sessionFile = createSessionFile(dir, [{ type: "session", version: 3, id: "child", cwd: dir }]);

		const piCommand = writeExecutable(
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

		const running = makeRunning(dir, sessionFile);
		const watch = watchWrapUp(running, piCommand);

		try {
			const result = await watch.watching;

			assert.equal(watch.state.restarts, 1);
			assert.equal(result.summary, `${REAP_NOTICE}\n\n${REPORT}`);
			assert.equal(result.summarySource, "watcher-reaped");
			assert.equal(result.timedOut, undefined, "a finished report must not be held until the hard deadline");
			assert.equal(result.exitCode, 0);
			assert.deepEqual(result.timeoutWrapUp, {
				kind: "timeout",
				seconds: RUN_TIMEOUT_SECONDS,
				threshold: WRAP_UP_THRESHOLD_PERCENT,
			});
		} finally {
			await watch.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

void it(
	"does not reap a starting continuation on the interrupted generation's final text, and reaps its own lingering report",
	{ timeout: TEST_TIMEOUT_MS },
	async () => {
		// Ticket 22: the interrupted generation's last message is assistant text, and the continuation has written
		// neither a transcript entry nor a run-open marker yet. That old text is not the continuation's report.
		const dir = createTestDir();
		const sessionFile = createSessionFile(dir, INTERRUPTED_TRANSCRIPT);
		const gateFile = `${sessionFile}.gate`;
		const running = makeRunning(dir, sessionFile, { launchEntryCount: INTERRUPTED_LAUNCH_ENTRY_COUNT });
		const watch = watchWrapUp(running, writeGatedContinuation(dir, sessionFile, gateFile));

		try {
			await waitUntil(
				() => watch.state.polls >= STARTUP_POLLS || watch.state.settled,
				`${STARTUP_POLLS} watcher polls of the continuation`,
			);

			assert.deepEqual(watch.signals, [], "the continuation was signalled while it started");
			assert.equal(watch.state.replacement?.exitCode, null, "the continuation ended while it started");

			writeFileSync(gateFile, "");
			const result = await watch.watching;

			assert.equal(watch.state.restarts, 1);
			assert.deepEqual(watch.signals, ["SIGTERM"]);
			assert.equal(result.summary, `${REAP_NOTICE}\n\n${REPORT}`);
			assert.equal(result.summarySource, "watcher-reaped");
			assert.equal(result.exitCode, 0);
			assert.equal(result.timedOut, undefined);
		} finally {
			await watch.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

void it(
	"ends a continuation that never reports at the hard deadline with the interrupted generation's output",
	{ timeout: TEST_TIMEOUT_MS },
	async () => {
		const dir = createTestDir();
		const sessionFile = createSessionFile(dir, INTERRUPTED_TRANSCRIPT);
		// The hard deadline falls after the polls a stale report needs to be reaped (see STARTUP_POLLS).
		const remainingMs = (STARTUP_POLLS + 1) * 1000;
		const startTime = Date.now() - RUN_TIMEOUT_SECONDS * 1000 + remainingMs;
		const hardDeadlineAt = startTime + RUN_TIMEOUT_SECONDS * 1000;
		const running = makeRunning(dir, sessionFile, { launchEntryCount: INTERRUPTED_LAUNCH_ENTRY_COUNT, startTime });
		// The gate never opens: the continuation is still starting when its time runs out.
		const watch = watchWrapUp(running, writeGatedContinuation(dir, sessionFile, `${sessionFile}.gate`));

		try {
			const result = await watch.watching;
			const firstSignalAt = watch.signalledAt[0];

			assert.equal(watch.state.restarts, 1);
			assert.equal(watch.signals[0], "SIGTERM");
			assert.ok(firstSignalAt !== undefined, "the continuation was never signalled");
			assert.ok(
				firstSignalAt >= hardDeadlineAt,
				`the continuation was signalled ${hardDeadlineAt - firstSignalAt} ms before its hard deadline`,
			);
			assert.equal(result.timedOut, "timeout");
			assert.notEqual(result.summarySource, "watcher-reaped");
			assert.ok(
				result.summary.includes(INTERRUPTED_TEXT),
				`the interrupted generation's output was not salvaged: ${result.summary}`,
			);
		} finally {
			await watch.stop();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);
