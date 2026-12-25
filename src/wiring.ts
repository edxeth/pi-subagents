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
	stopRunningSubagentWithDeps,
	wireSubagentSteerBackWithDeps,
} from "./child-run/running-registry.ts";
import { type ParentMessageSink, parentMessageSink, suspendParentDelivery } from "./messaging/parent-delivery.ts";
import {
	releaseVerifiedRunsForReload,
	type ShutdownRuntime,
	type ShutdownSubagentsOptions,
	shutdownSubagentsForParentExitWithRuntime,
} from "./child-run/shutdown.ts";
import { signalChildGroup } from "./process/process-group-stop.ts";
import {
	cacheCompletedSubagentResult,
	completedSubagentResults,
	moduleAbortController,
	parentExitSignal,
	runningSubagents,
	widgetManager,
} from "./child-run/state.ts";
import { formatElapsed } from "./text/elapsed-format.ts";
import { type WaitRuntime, waitForSubagentResult as waitForSubagentResultWithRuntime } from "./child-run/wait.ts";
import { restartSubagentForTimeoutWrapUp } from "./child-run/timeout/timeout-wrap-up.ts";
import { watchWorktreeRun } from "./worktree/lifecycle/worktree-run-end.ts";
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
			waitForSubagentResult: waitForSubagent,
		},
		signal,
	);
}

function deliverCompletedSubagentResultViaSteer(
	pi: Pick<ExtensionAPI, "sendMessage">,
	cached: CompletedSubagentResult,
) {
	return deliverCompletedSubagentResultViaSteerWithDeps(pi, cached, formatElapsed);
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

export async function waitForSubagent(params: WaitParams, signal?: AbortSignal) {
	return waitForSubagentResultWithRuntime(params, getWaitRuntime(), signal);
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
		terminateBackgroundChildProcess: signalChildGroup,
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
