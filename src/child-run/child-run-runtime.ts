import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { parentMessageSink } from "../messaging/parent-delivery.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { steerOutcomeWhenDone } from "./result-router.ts";
import { type SubagentToolResult, widgetManager } from "./state.ts";
import { getLaunchedSubagentResult } from "./wait-result.ts";
import { watchBackgroundSubagent, watchSubagent } from "./watch/child-watch.ts";

export interface ChildRunRuntime {
	watchBackgroundSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	watchSubagent(running: RunningSubagent, signal: AbortSignal): Promise<SubagentResult>;
	wireSubagentSteerBack(pi: ExtensionAPI, running: RunningSubagent, promise: Promise<SubagentResult>): void;
	getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal): Promise<SubagentToolResult>;
	startWidgetRefresh(): void;
}

export const CHILD_RUN_RUNTIME: ChildRunRuntime = {
	watchBackgroundSubagent,
	watchSubagent,
	wireSubagentSteerBack: (pi, running, promise) => steerOutcomeWhenDone(parentMessageSink(pi), running, promise),
	getLaunchedSubagentResult,
	startWidgetRefresh: () => widgetManager.update(),
};
