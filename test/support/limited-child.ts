import { ChildProcess } from "node:child_process";
import { appendFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { watchBackgroundSubagentWithRuntime } from "../../src/child-run/watch/background-watch.ts";
import { watchSubagentWithRuntime } from "../../src/child-run/watch/interactive-watch.ts";
import type { ChildRunningTool, ChildStateSnapshot } from "../../src/child-state/child-state-sidecar.ts";
import type { PollResult } from "../../src/mux/poll.ts";
import {
	consumeSubagentExitSignal,
	type SubagentExitRecord,
	writeSubagentExitSidecar,
} from "../../src/session/exit-sidecar.ts";
import { encodeProgressStamp, writeSubagentProgressSidecar } from "../../src/session/progress-sidecar.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { createDeferred, createSessionFile, createTestDir } from "./index.ts";
import { mockWatchClock } from "./watch-clock.ts";

const LAUNCH_ENTRY_COUNT = 1;

export const CHILD_MODES = ["background", "interactive"] as const;

export function watchLimitedChild(
	t: TestContext,
	mode: (typeof CHILD_MODES)[number],
	limits: Partial<RunningSubagent>,
	endOnStop: { code: number; record?: SubagentExitRecord } = { code: 143 },
) {
	const clock = mockWatchClock(t);
	const dir = createTestDir();
	const sessionFile = createSessionFile(dir, [{ type: "session", id: "sess", version: 3 }]);
	const child = new ChildProcess();
	const paneExit = createDeferred<() => PollResult>();
	const stopSeconds: number[] = [];

	const running: RunningSubagent = {
		id: "limited-child",
		name: "limited-child",
		task: "Import the tables",
		mode,
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		startTime: Date.now(),
		sessionFile,
		launchEntryCount: LAUNCH_ENTRY_COUNT,
		...(mode === "background" ? { childProcess: child } : { surface: "limited-pane" }),
		...limits,
	};

	const secondsRun = () => (Date.now() - running.startTime) / 1000;
	let ended = false;

	const exit = (code: number, record?: SubagentExitRecord) => {
		ended = true;

		if (record) writeSubagentExitSidecar(sessionFile, record);

		if (mode === "background") child.emit("exit", code);
		else paneExit.resolve(() => consumeSubagentExitSignal(sessionFile) ?? { reason: "sentinel", exitCode: code });
	};

	const stop = () => {
		if (ended) return;
		stopSeconds.push(secondsRun());
		exit(endOnStop.code, endOnStop.record);
	};

	const cancelling = new AbortController();

	const losePane = (reason: string) => {
		ended = true;
		paneExit.resolve(() => {
			throw new Error(reason);
		});
	};

	const watching =
		mode === "background"
			? watchBackgroundSubagentWithRuntime(running, { terminateBackgroundChildProcess: stop }, cancelling.signal)
			: watchSubagentWithRuntime(
					running,
					{
						async closeRunningSurface() {
							stop();
						},
						waitForExit: async () => (await paneExit.promise)(),
					},
					cancelling.signal,
				);

	return {
		running,
		sessionFile,
		stopSeconds,
		watching,
		exit,
		losePane,
		cancel() {
			cancelling.abort();

			if (mode === "interactive") losePane("Aborted");
		},
		sleepComputer(seconds: number) {
			t.mock.timers.setTime(Date.now() + seconds * 1000);
		},
		runUntil: (seconds: number) => clock.advance(Math.round((seconds - secondsRun()) * 1000)),
		settle: (withinSeconds: number) => clock.settle(watching, withinSeconds * 1000, `the ${mode} watch`),
		signOfLife() {
			writeSubagentProgressSidecar(sessionFile, encodeProgressStamp(1, Date.now()));
		},
		say(text: string) {
			appendFileSync(
				sessionFile,
				`${JSON.stringify({
					type: "message",
					id: `said-${Date.now()}`,
					timestamp: new Date().toISOString(),
					message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text }] },
				})}\n`,
			);
		},
	};
}

export function childStateAt(now: number, state: Partial<ChildStateSnapshot>) {
	const snapshot: ChildStateSnapshot = {
		pid: process.pid,
		generation: "g1",
		state: "tools",
		since: now,
		updatedAt: now,
		lastActivityAt: now,
		turns: 1,
		toolCalls: 1,
		nestedToolCalls: 0,
		runningTools: [],
		recentToolCalls: [],
		outputLines: [],
		transcript: true,
		...state,
	};

	return snapshot;
}

export function runningCall(call: Pick<ChildRunningTool, "id" | "name" | "startedAt"> & Partial<ChildRunningTool>) {
	const recorded: ChildRunningTool = { args: "{}", ...call };

	return recorded;
}
