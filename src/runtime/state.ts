import { outstandingWork } from "./outstanding-work.ts";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getSubagentTerminalStopReason } from "../session/session.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentCompletionStatus, SubagentResult } from "../types.ts";
import { resetParentDeliveryForTest } from "./parent-delivery.ts";
import { releaseSpawnWidthSlot, resetSpawnWidthForTest } from "./spawn-width.ts";
import { SubagentWidgetManager } from "./widget.ts";

export const runningSubagents = outstandingWork.running;

declare global {
	/** Kept across module evaluations like `piSubagentsOutstandingWorkV1`: a child that finishes after a parent `/reload` is found by id. */
	var piSubagentsCompletedResultsV1: Map<string, CompletedSubagentResult> | undefined;
}

export const completedSubagentResults = (globalThis.piSubagentsCompletedResultsV1 ??= new Map());

/**
 * Manual interactive children (auto-exit: false) complete when the operator
 * closes the pane. A forced mux/pane close can leave the shell EXIT-trap with a
 * non-zero status; if the child already produced a real final assistant message
 * and the watcher did not hit an error path, that close is a successful operator
 * close rather than a crash.
 */
function closedByOperator(result: SubagentResult, running?: Pick<RunningSubagent, "mode" | "autoExit">): boolean {
	return (
		running?.mode === "interactive" && running.autoExit === false && !result.error && hasRealSubagentOutput(result)
	);
}

function getSubagentCompletionStatus(
	result: SubagentResult,
	running?: Pick<RunningSubagent, "mode" | "autoExit">,
): SubagentCompletionStatus {
	if (result.error === "cancelled") return "cancelled";

	// A runaway the runtime had to kill is never a completion, whatever it
	// managed to print before the signal. Without this an interactive child with
	// `auto-exit: false` and real output falls through to the operator-close
	// check below and is filed as a success.
	if (result.timedOut) return "failed";

	// Processes that may still run are never a completion, even after a clean exit 0.
	if (result.timeoutKillFailed) return "failed";

	// Provider/network errors may set errorMessage with exitCode 0
	// (Pi exits cleanly even when model calls fail after retry exhaustion).
	if (result.errorMessage) return "failed";

	if (getSubagentTerminalStopReason(result.summary)) return "failed";

	if (result.exitCode === 0) return "completed";

	if (closedByOperator(result, running)) return "completed";

	return "failed";
}

/** True when the summary came from the child rather than runtime diagnostics. */
export function hasRealSubagentOutput(result: Pick<SubagentResult, "summary" | "summarySource">): boolean {
	return result.summarySource !== "runtime" && result.summary.trim() !== "";
}

export function buildCompletedSubagentResult(
	running: RunningSubagent,
	result: SubagentResult,
): CompletedSubagentResult {
	return {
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
}

export function cacheCompletedSubagentResult(
	running: RunningSubagent,
	result: SubagentResult,
): CompletedSubagentResult {
	const cached = buildCompletedSubagentResult(running, result);
	completedSubagentResults.set(running.id, cached);

	return cached;
}

export function clearSubagentShutdownTimer(running: RunningSubagent): void {
	if (!running.shutdownTimer) return;
	clearTimeout(running.shutdownTimer);
	running.shutdownTimer = undefined;
}

export const widgetManager = new SubagentWidgetManager(() => runningSubagents.values());

const WIDGET_MANAGER_KEY = Symbol.for("pi-subagents/widget-manager");

const MODULE_ABORT_KEY = Symbol.for("pi-subagents/poll-abort-controller");

/**
 * What a previous module load must offer to be torn down. Checked by shape, not
 * by class: the previous load owns a different class identity, so `instanceof`
 * against this load's classes would never match.
 */
const RESETTABLE_SCHEMA = Type.Object({ reset: Type.Function([], Type.Unknown()) });

const ABORTABLE_SCHEMA = Type.Object({ abort: Type.Function([], Type.Unknown()) });

function readGlobalSlot(key: symbol) {
	return Object.getOwnPropertyDescriptor(globalThis, key)?.value;
}

function writeGlobalSlot(key: symbol, value: SubagentWidgetManager | AbortController): void {
	Object.defineProperty(globalThis, key, { value, configurable: true, enumerable: true, writable: true });
}

function initializeModuleReloadState(): AbortController {
	// Tear the previous load down before this one replaces its slots.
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

export function asSubagentToolResult(result: SubagentToolResult): SubagentToolResult {
	return result;
}

export let moduleAbortController = initializeModuleReloadState();

/**
 * Aborted when this session's parent exit starts (`endParentSession`, also from an exit signal): every subagent wait
 * then ends without stopping its child (`wait-result.ts`). Unlike `moduleAbortController`, a replacement session
 * (/new, /resume, /fork) that reuses this module gets a fresh one (`renewParentExit`).
 */
let parentExitController = new AbortController();

export function parentExitSignal(): AbortSignal {
	return parentExitController.signal;
}

export function startParentExit(): void {
	parentExitController.abort();
}

/** A live controller is kept: a wait that still listens to it must be released by this session's exit. */
export function renewParentExit(): void {
	if (parentExitController.signal.aborted) parentExitController = new AbortController();
}

export let stopAfterCurrentSubagentBatch = false;

let currentSubagentBatchHasBlocking = false;

let currentSubagentBatchContinues = false;

export function resetSubagentBatchStopRequest(): void {
	stopAfterCurrentSubagentBatch = false;
	currentSubagentBatchHasBlocking = false;
	currentSubagentBatchContinues = false;
}

export function markSubagentBatchBlocking(): void {
	currentSubagentBatchHasBlocking = true;
}

export function isSubagentBatchBlocking(): boolean {
	return currentSubagentBatchHasBlocking;
}

/** Keep a batch with non-launch siblings running without arming a coordinator-only stop. */
export function setSubagentBatchContinuation(continues: boolean): void {
	currentSubagentBatchContinues = continues;

	if (continues) stopAfterCurrentSubagentBatch = false;
}

function isCoordinatorOnlyTurnDisabled(): boolean {
	return process.env.PI_SUBAGENT_DISABLE_COORDINATOR_ONLY_TURN === "1";
}

export function requestSubagentBatchStop(): void {
	if (isCoordinatorOnlyTurnDisabled()) return;

	if (currentSubagentBatchContinues) return;

	stopAfterCurrentSubagentBatch = true;
}

export function getCoordinatorOnlyTurnPrompt(): string {
	// The after-launch prompt that embeds this text already forbids claiming
	// results before the report appears. The opt-out branch repeats the
	// no-redo guard because no runtime stop backs it up.
	if (isCoordinatorOnlyTurnDisabled()) {
		return "You may continue with non-overlapping work after launching a tool_return=later_message subagent; leave the delegated work to the subagent.";
	}

	return "After a tool_return=later_message launch, the runtime may stop after this tool batch so the report can enter this chat.";
}

export function getSubagentBatchStopMetadata(): { terminate?: true } {
	return stopAfterCurrentSubagentBatch && !currentSubagentBatchHasBlocking ? { terminate: true } : {};
}

export function getWatcherSignal(_running: RunningSubagent, watcherAbort: AbortController): AbortSignal {
	return watcherAbort.signal;
}

export function resetRuntimeStateForTest(resetAmbient: () => void): void {
	resetAmbient();
	// A test may abort the module controller; the next test needs a live one.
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
