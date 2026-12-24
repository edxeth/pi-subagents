import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type BackgroundLaunchRuntime, launchBackgroundSubagentWithRuntime } from "./launch/process/background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "./launch/process/interactive.ts";
import type { SubagentLaunchContext } from "./launch/prep.ts";
import { cleanupNoSessionSessionFile } from "./launch/prep.ts";
import { closeSurfaceAsync } from "./mux/io.ts";
import { closeSurface } from "./mux.ts";
import type {
	CompletedSubagentResult,
	RunningSubagent,
	SubagentParamsInput,
	SubagentResult,
	WaitParams,
} from "./types.ts";
import { type BackgroundWatchRuntime, watchBackgroundSubagentWithRuntime } from "./child-run/watch/background-watch.ts";
import { type InteractiveWatchRuntime, watchSubagentWithRuntime } from "./child-run/watch/interactive-watch.ts";
import {
	deliverCompletedSubagentResultViaSteer as deliverCompletedSubagentResultViaSteerWithDeps,
	findTrackedSubagent,
	getLaunchedSubagentResultWithDeps,
	getStartedSubagentDetails,
	routeDetachedSubagentCompletion as routeDetachedSubagentCompletionWithDeps,
	stopRunningSubagentWithDeps,
	wireSubagentSteerBackWithDeps,
} from "./child-run/running-registry.ts";
import { type ParentMessageSink, parentMessageSink, suspendParentDelivery } from "./messaging/parent-delivery.ts";
import {
	releaseVerifiedRunsForReload,
	type ShutdownRuntime,
	type ShutdownSubagentsOptions,
	shutdownSubagentsForParentExitWithRuntime,
	terminateBackgroundChildProcess,
} from "./child-run/shutdown.ts";
import {
	cacheCompletedSubagentResult,
	completedSubagentResults,
	moduleAbortController,
	parentExitSignal,
	resetRuntimeStateForTest,
	runningSubagents,
	widgetManager,
} from "./child-run/state.ts";
import { formatElapsed } from "./text/elapsed-format.ts";
import { type WaitRuntime, waitForSubagentResult as waitForSubagentResultWithRuntime } from "./child-run/wait.ts";
import { restartSubagentForTimeoutWrapUp } from "./child-run/timeout/timeout-wrap-up.ts";
import { watchWorktreeRun } from "./worktree/lifecycle/worktree-run-end.ts";
import { rosterChanged } from "./agents/roster-change.ts";
import { requestVerifiedRunCancel } from "./vf/run/client.ts";

export {
	getWatcherSignal,
	moduleAbortController,
	renewParentExit,
	runningSubagents,
	startParentExit,
	widgetManager,
} from "./child-run/state.ts";

const SHELL_READY_DELAY_ENV = "PI_SUBAGENT_SHELL_READY_DELAY_MS";

export function getShellReadyDelayMs() {
	const raw = process.env[SHELL_READY_DELAY_ENV];
	const parsed = raw ? Number.parseInt(raw, 10) : Number.NaN;

	return Number.isFinite(parsed) && parsed >= 0 ? parsed : 500;
}

function updateWidget() {
	widgetManager.update();
}

export function startWidgetRefresh() {
	widgetManager.startRefresh();
}

export function getCompletedSubagentResultForTest(id: string) {
	return completedSubagentResults.get(id);
}

export function resetSubagentStateForTest() {
	resetRuntimeStateForTest(() => {});
}

export function setRunningSubagentForTest(running: RunningSubagent) {
	runningSubagents.set(running.id, running);
	rosterChanged();
}

export function renderSubagentWidgetForTest() {
	return widgetManager.renderForTest();
}

async function closeRunningSurface(running: RunningSubagent) {
	if (running.surfaceClosePromise) return running.surfaceClosePromise;

	if (!running.surface) return;
	const surface = running.surface;
	const closePromise = closeSurfaceAsync(surface);
	running.surfaceClosePromise = closePromise;

	try {
		await closePromise;

		if (running.surface === surface) running.surface = undefined;
	} finally {
		if (running.surfaceClosePromise === closePromise) running.surfaceClosePromise = undefined;
	}
}

export async function stopRunningSubagent(running: RunningSubagent, options: { operator?: boolean } = {}) {
	if (running.verifiedRunDir) {
		if (running.verifiedRunCancelDenied && !options.operator) {
			throw new Error(
				`Subagent "${running.name}" is a verified fan-out this session observes but is not an authorized ` +
					`recipient of (${running.verifiedRunId}). Cancel it from the /subagents overlay as the operator, ` +
					`or resume the run's originating session.`,
			);
		}

		try {
			requestVerifiedRunCancel(running.verifiedRunDir);
		} catch {}
	}

	await stopRunningSubagentWithDeps(running, closeRunningSurface);
	updateWidget();
}

export async function getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal) {
	return getLaunchedSubagentResultWithDeps(
		running,
		{
			formatElapsed,
			updateWidget,
			waitForSubagentResult,
		},
		signal,
	);
}

export function getStartedSubagentDetailsForTest(running: RunningSubagent) {
	return getStartedSubagentDetails(running);
}

export function getLaunchedSubagentResultForTest(running: RunningSubagent, signal?: AbortSignal) {
	return getLaunchedSubagentResult(running, signal);
}

export function routeDetachedSubagentCompletionForTest(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	result: SubagentResult,
) {
	return routeDetachedSubagentCompletion(pi, running, result);
}

function deliverCompletedSubagentResultViaSteer(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cached: CompletedSubagentResult,
) {
	return deliverCompletedSubagentResultViaSteerWithDeps(pi, cached, formatElapsed);
}

function routeDetachedSubagentCompletion(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	result: SubagentResult,
) {
	return routeDetachedSubagentCompletionWithDeps(pi, running, result, formatElapsed, updateWidget);
}

export function wireSubagentSteerBack(
	pi: ExtensionAPI,
	running: RunningSubagent,
	watchPromise: Promise<SubagentResult>,
) {
	wireSubagentSteerBackWithDeps(parentMessageSink(pi), running, watchPromise, formatElapsed, updateWidget);
}

function getWaitRuntime() {
	return {
		runningSubagents,
		completedSubagentResults,
		findTrackedSubagent,
		cacheCompletedSubagentResult,
		updateWidget,
		deliverCompletedSubagentResultViaSteer,
		stopRunningSubagent: (running) => stopRunningSubagentWithDeps(running, closeRunningSurface),
		closeSurface,
		parentExitSignal: parentExitSignal(),
	} satisfies WaitRuntime;
}

async function waitForSubagentResult(params: WaitParams, signal?: AbortSignal) {
	return waitForSubagentResultWithRuntime(params, getWaitRuntime(), signal);
}

export function waitForSubagentForTest(params: WaitParams, signal?: AbortSignal) {
	return waitForSubagentResult(params, signal);
}

function getBackgroundLaunchRuntime() {
	return {
		getContextWindow: (modelRef) => widgetManager.resolveModelContextWindow(modelRef),
	} satisfies BackgroundLaunchRuntime;
}

export async function launchBackgroundSubagent(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	runtime = getBackgroundLaunchRuntime(),
) {
	const running = await launchBackgroundSubagentWithRuntime(params, ctx, runtime);
	runningSubagents.set(running.id, running);

	return running;
}

function getBackgroundWatchRuntime() {
	return {
		cleanupNoSessionSessionFile,
		terminateBackgroundChildProcess,
		restartForTimeoutWrapUp: (running, signal) =>
			restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs }, signal),
	} satisfies BackgroundWatchRuntime;
}

export async function watchBackgroundSubagent(running: RunningSubagent, signal?: AbortSignal) {
	return watchWorktreeRun(running, () =>
		watchBackgroundSubagentWithRuntime(running, getBackgroundWatchRuntime(), signal ?? moduleAbortController.signal),
	);
}

function getInteractiveLaunchRuntime() {
	return {
		getContextWindow: (modelRef) => widgetManager.resolveModelContextWindow(modelRef),
		getShellReadyDelayMs,
	} satisfies InteractiveLaunchRuntime;
}

export async function launchSubagent(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	options?: { surface?: string },
) {
	const running = await launchInteractiveSubagent(params, ctx, getInteractiveLaunchRuntime(), options);
	runningSubagents.set(running.id, running);

	return running;
}

function getInteractiveWatchRuntime() {
	return {
		cleanupNoSessionSessionFile,
		closeRunningSurface,
		restartForTimeoutWrapUp: (running, signal) =>
			restartSubagentForTimeoutWrapUp(running, { getShellReadyDelayMs }, signal),
	} satisfies InteractiveWatchRuntime;
}

export async function watchSubagent(running: RunningSubagent, signal?: AbortSignal) {
	return watchWorktreeRun(running, () =>
		watchSubagentWithRuntime(running, getInteractiveWatchRuntime(), signal ?? moduleAbortController.signal),
	);
}

function getShutdownRuntime() {
	return {
		runningSubagents,
		completedSubagentResults,
		parentCloseEscalationMs: 5000,
		updateWidget,
		closeRunningSurface,
	} satisfies ShutdownRuntime;
}

export function shutdownSubagentsForParentExit(options?: ShutdownSubagentsOptions) {
	return shutdownSubagentsForParentExitWithRuntime(getShutdownRuntime(), options);
}

export function keepSubagentsAcrossReload(pi: ParentMessageSink) {
	suspendParentDelivery(pi);
	widgetManager.detachContext();
	releaseVerifiedRunsForReload(runningSubagents);
}

export function shutdownSubagentsForTest(options?: ShutdownSubagentsOptions) {
	return shutdownSubagentsForParentExit(options);
}
