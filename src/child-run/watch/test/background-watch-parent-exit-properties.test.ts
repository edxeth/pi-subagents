import { ChildProcess } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { mock } from "node:test";
import * as fc from "fast-check";
import { watchBackgroundSubagentWithRuntime } from "../background-watch.ts";
import { shutdownSubagentsForParentExitWithRuntime } from "../../shutdown.ts";
import { removeEphemeralSession } from "../../../session/ephemeral-session.ts";
import type { RunningSubagent, SubagentResult } from "../../../types.ts";
import { assert, createSessionFile, createTestDir, describe, it, rmSync } from "../../../../test/support/index.ts";

const TIMEOUT_SECONDS = 50;

type DetachPoint = "first generation" | "wrap-up restart" | "replacement generation";

interface Scenario {
	noSession: boolean;
	detachAt: DetachPoint;
	beforeDetachMs: number;
}

const scenario = fc.record({
	noSession: fc.boolean(),
	detachAt: fc.constantFrom<DetachPoint>("first generation", "wrap-up restart", "replacement generation"),
	beforeDetachMs: fc.integer({ min: 0, max: (TIMEOUT_SECONDS - 10) * 1000 }),
});

async function advanceClock(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 250) {
		mock.timers.tick(250);
		// oxlint-disable-next-line eslint/no-await-in-loop -- Each step must let the promise callbacks it released run first.
		await new Promise((resolve) => setImmediate(resolve));
	}
}

function exitParent(running: RunningSubagent) {
	return shutdownSubagentsForParentExitWithRuntime({
		runningSubagents: new Map([[running.id, running]]),
		completedSubagentResults: new Map(),
		parentCloseEscalationMs: 1000,
		updateWidget() {},
		closeRunningSurface: () => Promise.resolve(),
	});
}

async function runScenario({ noSession, detachAt, beforeDetachMs }: Scenario) {
	const dir = createTestDir();
	mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });

	try {
		const first = new ChildProcess();
		const replacement = new ChildProcess();
		const signals: NodeJS.Signals[] = [];
		let restartEntered!: () => void;
		const entered = new Promise<void>((resolve) => (restartEntered = resolve));
		let allowRestart!: () => void;
		const gate = new Promise<void>((resolve) => (allowRestart = resolve));
		const wrapsUp = detachAt !== "first generation";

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
			childProcess: first,
		};

		if (wrapsUp) running.timeoutWrapUp = { kind: "timeout", seconds: TIMEOUT_SECONDS, threshold: 80 };

		mkdirSync(`${running.sessionFile}.inbox`);
		let settled: SubagentResult | undefined;

		const watching = watchBackgroundSubagentWithRuntime(
			running,
			{
				cleanupNoSessionSessionFile: (current) => {
					if (current.noSession) removeEphemeralSession(current.sessionFile);
				},
				terminateBackgroundChildProcess: (_running, signal) => {
					signals.push(signal);
				},
				async restartForTimeoutWrapUp(current) {
					restartEntered();
					await gate;
					current.childProcess = replacement;
				},
			},
			new AbortController().signal,
		).then((result) => {
			settled = result;

			return result;
		});

		await advanceClock(beforeDetachMs);

		if (detachAt === "first generation") {
			await exitParent(running);
		} else {
			first.emit("exit", 0);
			await entered;

			if (detachAt === "wrap-up restart") {
				await exitParent(running);
				allowRestart();
			} else {
				allowRestart();
				await advanceClock(1000);
				await exitParent(running);
			}
		}

		const signalsAtDetach = signals.length;
		const live = wrapsUp ? replacement : first;
		await advanceClock((TIMEOUT_SECONDS + 10) * 1000);

		assert.deepEqual(signals.slice(signalsAtDetach), [], "the watch enforced a limit after the parent exited");
		assert.ok(settled, "the watch did not settle at parent exit");
		assert.equal(settled.error, undefined, "a detached continue child is not a failure");
		assert.equal(existsSync(running.sessionFile), true, "the session file of a running child was removed");

		live.emit("exit", 0);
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
