import { shutdownSubagentsForParentExit } from "../../shutdown.ts";
import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { mock } from "node:test";
import * as fc from "fast-check";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import { setRunningSubagent } from "../../../../test/support/running-subagents.ts";
import type { RunningSubagent, SubagentResult } from "../../../types.ts";
import { assert, createSessionFile, createTestDir, describe, it, rmSync } from "../../../../test/support/index.ts";

const TIMEOUT_SECONDS = 50;

interface Scenario {
	noSession: boolean;
	beforeDetachMs: number;
}

const scenario = fc.record({
	noSession: fc.boolean(),
	beforeDetachMs: fc.integer({ min: 0, max: (TIMEOUT_SECONDS - 1) * 1000 }),
});

async function advanceClock(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 250) {
		mock.timers.tick(250);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function exitParent(running: RunningSubagent) {
	setRunningSubagent(running);

	return shutdownSubagentsForParentExit({ closeSurface: () => Promise.resolve(), escalationMs: 1000 });
}

async function runScenario({ noSession, beforeDetachMs }: Scenario) {
	const dir = createTestDir();
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });

	try {
		const child = new ChildProcess();
		const signals: NodeJS.Signals[] = [];

		const running: RunningSubagent = {
			id: "continuing-background",
			name: "continuing-background",
			task: "Keep working after the parent exits",
			mode: "background",
			executionState: "running",
			deliveryState: "awaited",
			parentClosePolicy: "continue",
			async: true,
			noSession,
			startTime: Date.now(),
			timeoutBudget: { timeoutSeconds: TIMEOUT_SECONDS },
			sessionFile: createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]),
			childProcess: child,
		};

		mkdirSync(`${running.sessionFile}.inbox`);
		let settled: SubagentResult | undefined;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				terminateBackgroundChildProcess: (_running, signal) => {
					signals.push(signal);
				},
			},
			new AbortController().signal,
		).then((result) => {
			settled = result;

			return result;
		});

		await advanceClock(beforeDetachMs);

		await exitParent(running);

		const signalsAtDetach = signals.length;
		await advanceClock((TIMEOUT_SECONDS + 10) * 1000);

		assert.deepEqual(signals.slice(signalsAtDetach), [], "the watch enforced a limit after the parent exited");
		assert.ok(settled, "the watch did not settle at parent exit");
		assert.equal(settled.error, undefined, "a detached continue child is not a failure");
		assert.equal(existsSync(running.sessionFile), true, "the session file of a running child was removed");

		child.emit("exit", 0);
		assert.equal(
			existsSync(running.sessionFile),
			!noSession,
			noSession ? "the ended no-session child's file was kept" : "a kept session was removed",
		);
		await watching;
	} finally {
		mock.timers.reset();
		rmSync(dir, { recursive: true, force: true });
	}
}

void describe("background watch at parent exit, wherever the exit lands", () => {
	void it("never enforces a limit after the parent exits, and removes only a no-session child's file, only once it ends", async () => {
		await fc.assert(fc.asyncProperty(scenario, runScenario), { numRuns: 60 });
	});
});
