import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { steerOutcomeWhenDone } from "../child-run/result-router.ts";
import { moduleAbortController, type SubagentToolResult, widgetManager } from "../child-run/state.ts";
import { closeRunningSurface } from "../child-run/stop-running.ts";
import { getLaunchedSubagentResult } from "../child-run/wait-result.ts";
import {
	type BackgroundWatchRuntime,
	watchBackgroundSubagentWithRuntime,
} from "../child-run/watch/background-watch.ts";
import { type InteractiveWatchRuntime, watchSubagentWithRuntime } from "../child-run/watch/interactive-watch.ts";
import { parentMessageSink } from "../messaging/parent-delivery.ts";
import { signalChildGroup } from "../process/process-group-stop.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { watchWorktreeRun } from "../worktree/lifecycle/worktree-run-end.ts";
import { getShellReadyDelayMs } from "./process/shell-ready-delay.ts";
import { restartSubagentForTimeoutWrapUp } from "./process/timeout-wrap-up.ts";

export interface ChildRunRuntime {
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	wireSubagentSteerBack(pi: ExtensionAPI, running: RunningSubagent, promise: Promise<SubagentResult>): void;
	getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal): Promise<SubagentToolResult>;
	startWidgetRefresh(): void;
}

const WATCH_RUNTIME: BackgroundWatchRuntime & InteractiveWatchRuntime = {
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

export const CHILD_RUN_RUNTIME: ChildRunRuntime = {
	watchBackgroundSubagent,
	watchSubagent,
	wireSubagentSteerBack: (pi, running, promise) => steerOutcomeWhenDone(parentMessageSink(pi), running, promise),
	getLaunchedSubagentResult,
	startWidgetRefresh: () => widgetManager.update(),
};
