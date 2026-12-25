import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { launchBackgroundSubagentWithRuntime } from "./launch/process/background.ts";
import { type InteractiveLaunchRuntime, launchInteractiveSubagent } from "./launch/process/interactive.ts";
import type { LaunchRuntime } from "./launch/process/running-record.ts";
import type { SubagentLaunchContext } from "./launch/prep.ts";
import { cleanupNoSessionSessionFile } from "./launch/prep.ts";
import { closeSurfaceAsync } from "./mux/io.ts";
import type { RunningSubagent, SubagentParamsInput, SubagentResult, WaitParams } from "./types.ts";
import { type BackgroundWatchRuntime, watchBackgroundSubagentWithRuntime } from "./child-run/watch/background-watch.ts";
import { type InteractiveWatchRuntime, watchSubagentWithRuntime } from "./child-run/watch/interactive-watch.ts";
import { launchedSubagentResult, stopRunningSubagentWithDeps } from "./child-run/running-registry.ts";
import { steerOutcomeWhenDone } from "./child-run/result-router.ts";
import { type ParentMessageSink, parentMessageSink, suspendParentDelivery } from "./messaging/parent-delivery.ts";
import {
	releaseVerifiedRunsForReload,
	type ShutdownSubagentsOptions,
	endSubagentsForParentExit,
} from "./child-run/shutdown.ts";
import { signalChildGroup } from "./process/process-group-stop.ts";
import { moduleAbortController, runningSubagents, widgetManager } from "./child-run/state.ts";
import { waitForSubagentResult } from "./child-run/wait-result.ts";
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
	widgetManager.update();
}

export async function getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal) {
	return launchedSubagentResult(running, (id) => waitForSubagent({ id }, signal));
}

export function wireSubagentSteerBack(
	pi: ExtensionAPI,
	running: RunningSubagent,
	watchPromise: Promise<SubagentResult>,
) {
	steerOutcomeWhenDone(parentMessageSink(pi), running, watchPromise);
}

export async function waitForSubagent(params: WaitParams, signal?: AbortSignal) {
	return waitForSubagentResult(params, (running) => stopRunningSubagentWithDeps(running, closeRunningSurface), signal);
}

function getBackgroundLaunchRuntime() {
	return {
		getContextWindow: (modelRef) => widgetManager.resolveModelContextWindow(modelRef),
	} satisfies LaunchRuntime;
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

export async function launchSubagent(params: SubagentParamsInput, ctx: SubagentLaunchContext) {
	const running = await launchInteractiveSubagent(params, ctx, getInteractiveLaunchRuntime());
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

export function shutdownSubagentsForParentExit(options?: ShutdownSubagentsOptions) {
	return endSubagentsForParentExit(closeRunningSurface, options);
}

export function keepSubagentsAcrossReload(pi: ParentMessageSink) {
	suspendParentDelivery(pi);
	widgetManager.detachContext();
	releaseVerifiedRunsForReload();
}
