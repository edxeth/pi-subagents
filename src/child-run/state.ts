import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { releaseSpawnWidthSlot } from "../launch/spawn-width.ts";
import { agentsBusySpan } from "../panel/busy-span.ts";
import { panelCollapse } from "../panel/panel-collapse.ts";
import { SubagentWidgetManager } from "../panel/widget.ts";
import { getSubagentTerminalStopReason } from "../session/session.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";
import { isAsyncRun, outstandingWork } from "./outstanding-work.ts";

export const runningSubagents = outstandingWork.running;

interface ModuleEvaluation {
	widget: { reset(): void };
	polls: AbortController;
}

declare global {
	var piSubagentsCompletedResultsV1: Map<string, CompletedSubagentResult> | undefined;
	var piSubagentsModuleEvaluationV1: ModuleEvaluation | undefined;
}

export const completedSubagentResults = (globalThis.piSubagentsCompletedResultsV1 ??= new Map<
	string,
	CompletedSubagentResult
>());

function closedByOperator(result: SubagentResult, running: Pick<RunningSubagent, "mode" | "autoExit">) {
	return running.mode === "interactive" && running.autoExit === false && !result.error && hasRealSubagentOutput(result);
}

function getSubagentCompletionStatus(result: SubagentResult, running: Pick<RunningSubagent, "mode" | "autoExit">) {
	if (result.error === "cancelled") return "cancelled";

	if (result.timedOut) return "failed";

	if (result.timeoutKillFailed) return "failed";

	if (result.errorMessage) return "failed";

	if (getSubagentTerminalStopReason(result.summary)) return "failed";

	if (result.exitCode === 0) return "completed";

	if (closedByOperator(result, running)) return "completed";

	return "failed";
}

export function hasRealSubagentOutput(result: Pick<SubagentResult, "summary" | "summarySource">) {
	return result.summarySource !== "runtime" && result.summary.trim() !== "";
}

export function buildCompletedSubagentResult(running: RunningSubagent, result: SubagentResult) {
	const completed: CompletedSubagentResult = {
		...result,
		id: running.id,
		agent: running.agent,
		mode: running.mode,
		status: getSubagentCompletionStatus(result, running),
		deliveryState: running.deliveryState,
		parentClosePolicy: running.parentClosePolicy,
		async: isAsyncRun(running),
		autoExit: running.autoExit,
		noSession: running.noSession,
		reportContextUsage: running.reportContextUsage,
		deliveredTo: null,
	};

	return completed;
}

export function cacheCompletedSubagentResult(running: RunningSubagent, result: SubagentResult) {
	const cached = buildCompletedSubagentResult(running, result);
	completedSubagentResults.set(running.id, cached);

	return cached;
}

export function clearSubagentShutdownTimer(running: RunningSubagent) {
	if (!running.shutdownTimer) return;
	clearTimeout(running.shutdownTimer);
	running.shutdownTimer = undefined;
}

// WARNING: agentsBusySpan follows the running map between draws and survives /reload; a manager built without it keeps a span of its own.
export const widgetManager = new SubagentWidgetManager(() => runningSubagents.values(), panelCollapse, agentsBusySpan);

export function removeRunningSubagent(running: RunningSubagent) {
	releaseSpawnWidthSlot(running);
	runningSubagents.delete(running.id);
	widgetManager.update();
}

function initializeModuleReloadState() {
	const previous = globalThis.piSubagentsModuleEvaluationV1;
	previous?.widget.reset();
	previous?.polls.abort();

	const polls = new AbortController();
	globalThis.piSubagentsModuleEvaluationV1 = { widget: widgetManager, polls };

	return polls;
}

export type SubagentToolResult = AgentToolResult<unknown> & {
	terminate?: true;
};

export function asSubagentToolResult(result: SubagentToolResult) {
	return result;
}

export let moduleAbortController = initializeModuleReloadState();

export function renewModuleReloadState() {
	moduleAbortController = initializeModuleReloadState();
}

let parentExitController = new AbortController();

export function parentExitSignal() {
	return parentExitController.signal;
}

export function startParentExit() {
	parentExitController.abort();
}

export function renewParentExit() {
	if (parentExitController.signal.aborted) parentExitController = new AbortController();
}

export function getWatcherSignal(_running: RunningSubagent, watcherAbort: AbortController) {
	return watcherAbort.signal;
}
