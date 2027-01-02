import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { releaseSpawnWidthSlot } from "./spawn-width.ts";
import { panelCollapse } from "../panel/panel-collapse.ts";
import { SubagentWidgetManager } from "../panel/widget.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";
import { agentsBusySpan } from "./agents-busy-span.ts";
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

type EndedRun = Pick<RunningSubagent, "mode" | "autoExit" | "operatorStop">;

// WARNING: the run's own verdict decides: a verified run that failed before the operator's stop reached it stays a failure.
function operatorCancelledVerifiedRun(result: SubagentResult, running: EndedRun) {
	return running.operatorStop !== undefined && result.verifiedRunCancelled === true;
}

function getSubagentCompletionStatus(result: SubagentResult, running: EndedRun) {
	if (result.error === "cancelled" || operatorCancelledVerifiedRun(result, running)) return "cancelled";

	if (result.timedOut) return "failed";

	if (result.timeoutKillFailed) return "failed";

	if (result.errorMessage) return "failed";

	if (result.stoppedBeforeResult) return "failed";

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
		operatorStop: running.operatorStop,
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

function startModuleEvaluation() {
	const previous = globalThis.piSubagentsModuleEvaluationV1;
	previous?.widget.reset();
	previous?.polls.abort();

	const evaluation: ModuleEvaluation = { widget: widgetManager, polls: new AbortController() };
	globalThis.piSubagentsModuleEvaluationV1 = evaluation;

	return evaluation;
}

// WARNING: read this evaluation's own object, never the slot: after a /reload the slot holds the next evaluation's, whose polls still run.
export const moduleEvaluation = startModuleEvaluation();

export type SubagentToolResult = AgentToolResult<unknown> & {
	terminate?: true;
};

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
