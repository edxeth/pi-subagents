import { outstandingWork } from "./outstanding-work.ts";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getSubagentTerminalStopReason } from "../session/session.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";
import { noteCoordinatorTurnStopRequest } from "./coordinator-turn-stop.ts";
import { resetParentDeliveryForTest } from "../messaging/parent-delivery.ts";
import { releaseSpawnWidthSlot, resetSpawnWidthForTest } from "../launch/spawn-width.ts";
import { agentsBusySpan } from "../panel/busy-span.ts";
import { panelCollapse } from "../panel/panel-collapse.ts";
import { SubagentWidgetManager } from "../panel/widget.ts";

export const runningSubagents = outstandingWork.running;

declare global {
	var piSubagentsCompletedResultsV1: Map<string, CompletedSubagentResult> | undefined;
}

export const completedSubagentResults = (globalThis.piSubagentsCompletedResultsV1 ??= new Map());

function closedByOperator(result: SubagentResult, running?: Pick<RunningSubagent, "mode" | "autoExit">) {
	return (
		running?.mode === "interactive" && running.autoExit === false && !result.error && hasRealSubagentOutput(result)
	);
}

function getSubagentCompletionStatus(result: SubagentResult, running?: Pick<RunningSubagent, "mode" | "autoExit">) {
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
		async: running.async !== false,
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

const WIDGET_MANAGER_KEY = Symbol.for("pi-subagents/widget-manager");

const MODULE_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

const RESETTABLE_SCHEMA = Type.Object({ reset: Type.Function([], Type.Unknown()) });

const ABORTABLE_SCHEMA = Type.Object({ abort: Type.Function([], Type.Unknown()) });

function readGlobalSlot(key: symbol) {
	return Object.getOwnPropertyDescriptor(globalThis, key)?.value;
}

function writeGlobalSlot(key: symbol, value: SubagentWidgetManager | AbortController) {
	Object.defineProperty(globalThis, key, { value, configurable: true, enumerable: true, writable: true });
}

function initializeModuleReloadState() {
	const previousWidgetManager = readGlobalSlot(WIDGET_MANAGER_KEY);

	if (Value.Check(RESETTABLE_SCHEMA, previousWidgetManager)) previousWidgetManager.reset();

	const previousAbortController = readGlobalSlot(MODULE_ABORT_KEY);

	if (Value.Check(ABORTABLE_SCHEMA, previousAbortController)) previousAbortController.abort();

	const controller = new AbortController();
	writeGlobalSlot(WIDGET_MANAGER_KEY, widgetManager);
	writeGlobalSlot(MODULE_ABORT_KEY, controller);

	return controller;
}

export type SubagentToolResult = AgentToolResult<unknown> & {
	terminate?: true;
};

export function asSubagentToolResult(result: SubagentToolResult) {
	return result;
}

export let moduleAbortController = initializeModuleReloadState();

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

export let stopAfterCurrentSubagentBatch = false;

let currentSubagentBatchHasBlocking = false;

let currentSubagentBatchContinues = false;

export function resetSubagentBatchStopRequest() {
	stopAfterCurrentSubagentBatch = false;
	noteCoordinatorTurnStopRequest(false);
	currentSubagentBatchHasBlocking = false;
	currentSubagentBatchContinues = false;
}

export function markSubagentBatchBlocking() {
	currentSubagentBatchHasBlocking = true;
}

export function isSubagentBatchBlocking() {
	return currentSubagentBatchHasBlocking;
}

export function setSubagentBatchContinuation(continues: boolean) {
	currentSubagentBatchContinues = continues;

	if (continues) {
		stopAfterCurrentSubagentBatch = false;
		noteCoordinatorTurnStopRequest(false);
	}
}

const DISABLE_COORDINATOR_ONLY_TURN_ENV = "PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN";

function isCoordinatorOnlyTurnDisabled() {
	return process.env[DISABLE_COORDINATOR_ONLY_TURN_ENV] === "1";
}

export function requestSubagentBatchStop() {
	if (isCoordinatorOnlyTurnDisabled()) return;

	if (currentSubagentBatchContinues) return;

	stopAfterCurrentSubagentBatch = true;
	noteCoordinatorTurnStopRequest(true);
}

export function getCoordinatorOnlyTurnPrompt() {
	if (isCoordinatorOnlyTurnDisabled()) {
		return "You may continue with non-overlapping work after launching a later_message subagent; leave the delegated work to the subagent.";
	}

	return "After a later_message launch, the runtime may stop after this tool batch so the report can enter this chat.";
}

export function getSubagentBatchStopMetadata() {
	const metadata: { terminate?: true } =
		stopAfterCurrentSubagentBatch && !currentSubagentBatchHasBlocking ? { terminate: true } : {};

	return metadata;
}

export function getWatcherSignal(_running: RunningSubagent, watcherAbort: AbortController) {
	return watcherAbort.signal;
}

export function resetRuntimeStateForTest(resetAmbient: () => void) {
	resetAmbient();
	moduleAbortController = initializeModuleReloadState();
	renewParentExit();

	for (const agent of runningSubagents.values()) {
		clearSubagentShutdownTimer(agent);
		agent.abortController?.abort();
		releaseSpawnWidthSlot(agent);
	}

	runningSubagents.clear();
	completedSubagentResults.clear();
	resetSpawnWidthForTest();
	resetParentDeliveryForTest();
	resetSubagentBatchStopRequest();
	widgetManager.reset();
}
