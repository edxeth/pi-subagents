import { cleanupNoSessionSessionFile } from "../../launch/prep.ts";
import { getShellReadyDelayMs } from "../../launch/process/shell-ready-delay.ts";
import { signalChildGroup } from "../../process/process-group-stop.ts";
import type { RunningSubagent } from "../../types.ts";
import { watchWorktreeRun } from "../../worktree/lifecycle/worktree-run-end.ts";
import { moduleAbortController } from "../state.ts";
import { closeRunningSurface } from "../stop-running.ts";
import { restartSubagentForTimeoutWrapUp } from "../timeout/timeout-wrap-up.ts";
import { type BackgroundWatchRuntime, watchBackgroundSubagentWithRuntime } from "./background-watch.ts";
import { type InteractiveWatchRuntime, watchSubagentWithRuntime } from "./interactive-watch.ts";

const WATCH_RUNTIME: BackgroundWatchRuntime & InteractiveWatchRuntime = {
	cleanupNoSessionSessionFile,
	terminateBackgroundChildProcess: signalChildGroup,
	closeRunningSurface,
	restartForTimeoutWrapUp: (running, signal) =>
		restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs }, signal),
};

export async function watchBackgroundSubagent(running: RunningSubagent, signal = moduleAbortController.signal) {
	return watchWorktreeRun(running, () => watchBackgroundSubagentWithRuntime(running, WATCH_RUNTIME, signal));
}

export async function watchSubagent(running: RunningSubagent, signal = moduleAbortController.signal) {
	return watchWorktreeRun(running, () => watchSubagentWithRuntime(running, WATCH_RUNTIME, signal));
}
