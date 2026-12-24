import { existsSync, rmSync } from "node:fs";
import { forgetLauncherLink } from "../../launch/process/launcher-link.ts";
import { traceSubagentLaunch } from "../../launch/process/trace.ts";
import type { PollResult } from "../../mux/poll.ts";
import { consumeSubagentExitSignal } from "../../mux.ts";
import { getInteractiveProcessFile, getSpawnedMarkerFile } from "../../session/interactive-process.ts";
import { findLastSubagentOutputWithSource, getNewEntries, type SubagentOutput } from "../../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import { collectChildRunUsage } from "../../observe/child-run-usage.ts";
import { discardDeclaredWait } from "../../observe/child-progress-observer.ts";
import { resolveFinalContextUsage } from "../../observe/final-context-usage.ts";
import { createInteractiveDeadlineClock, type CloseInteractiveSurface } from "./interactive-deadline-clock.ts";
import { InteractiveWatchDetachedError, waitForInteractiveExit } from "./interactive-exit-wait.ts";
import type { DueTimeoutWrapUp, ExpiredTimeoutBudget } from "../timeout/timeout-budget.ts";
import { startTimeoutWrapUpWithinDeadline } from "../timeout/timeout-restart.ts";
import { withTimeoutWrapUp, writeTimeoutVerdict } from "../timeout/timeout-result.ts";

export interface InteractiveWatchRuntime {
	cleanupNoSessionSessionFile(running: RunningSubagent): void;
	closeRunningSurface(running: RunningSubagent): Promise<void>;
	restartForTimeoutWrapUp?(running: RunningSubagent, signal: AbortSignal): Promise<void>;
	waitForExit?: typeof waitForInteractiveExit;
}

type TimeoutOutcomeFields = Pick<
	SubagentResult,
	"timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed"
>;

type InteractiveGenerationOutcome =
	| { kind: "restart" }
	| { kind: "detached" }
	| { kind: "result"; result: SubagentResult };

async function waitForCloseBackoff(backoffMs: readonly number[], attempt: number) {
	if (backoffMs[attempt] > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
}

async function closeTimedOutSurface(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	abortOnFailure: boolean,
) {
	const targetSurface = running.surface;

	if (!targetSurface) return true;
	const backoffMs = [0, 250, 1000];

	for (let attempt = 0; attempt < backoffMs.length; attempt++) {
		// oxlint-disable-next-line eslint/no-await-in-loop -- Retry with backoff: each attempt follows the previous delay and failure.
		await waitForCloseBackoff(backoffMs, attempt);

		if (running.surface !== targetSurface) return true;

		try {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Retry: a new close attempt only follows a failed one.
			await runtime.closeRunningSurface(running);
			running.timeoutKillFailed = false;

			return true;
		} catch (error) {
			traceSubagentLaunch("interactive.timeout.closeFailed", {
				name: running.name,
				surface: targetSurface,
				attempt: attempt + 1,
				errorMessage: error instanceof Error ? error.message : String(error),
			});
		}
	}

	running.timeoutKillFailed = true;

	if (abortOnFailure) running.abortController?.abort();

	return false;
}

async function closeSurfaceRecordingFailure(running: RunningSubagent, runtime: InteractiveWatchRuntime) {
	const surface = running.surface;

	try {
		await runtime.closeRunningSurface(running);
	} catch (error) {
		running.stopUnprovenReason = `closing its pane ${surface ?? "(unknown)"} failed: ${error instanceof Error ? error.message : String(error)}`;
	}

	cleanupDoneSentinel(running);
}

function buildInteractiveRestartTimeoutResult(running: RunningSubagent, expiry: ExpiredTimeoutBudget) {
	const timeoutFields = recordTimeoutOutcome(running, false);
	const result = buildInteractiveTimeoutExitResult(running, timeoutFields);

	if (!timeoutFields.timedOut) {
		result.timedOut = expiry.kind;
		result.timedOutAfter = expiry.seconds;
	}

	return result;
}

export function pickFinalUsageSource(pollResult: PollResult, exitSignal: PollResult | null | undefined) {
	return pollResult.contextTokens === undefined ? (exitSignal ?? pollResult) : pollResult;
}

function childPingedBeforeTimeLimit(
	timeLimitClosedPane: boolean,
	pollResult: PollResult,
	exitSignal: PollResult | null | undefined,
) {
	return !timeLimitClosedPane && (pollResult.reason === "ping" || exitSignal?.reason === "ping");
}

function recordTimeoutOutcome(running: RunningSubagent, childPinged: boolean) {
	const expiry = running.timeoutExpiry;

	if (!expiry) return {} satisfies TimeoutOutcomeFields;

	if (childPinged) return {} satisfies TimeoutOutcomeFields;

	if (!running.noSession) writeTimeoutVerdict(running, expiry.kind);

	const fields: TimeoutOutcomeFields = { timedOut: expiry.kind, timedOutAfter: expiry.seconds };

	if (running.timeoutBlocksResume === true) fields.timeoutBlocksResume = true;

	if (running.timeoutKillFailed === true) fields.timeoutKillFailed = true;

	return fields;
}

interface WrapUpContinuation {
	kind: "continue";
}

interface WrapUpRestartResult {
	kind: "result";
	result: SubagentResult;
}

type WrapUpRestartOutcome = WrapUpContinuation | WrapUpRestartResult;

async function restartForWrapUpGeneration(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
) {
	try {
		if (!runtime.restartForTimeoutWrapUp) {
			throw new Error("Timeout wrap-up restart is unavailable.");
		}

		const restartForTimeoutWrapUp = runtime.restartForTimeoutWrapUp.bind(runtime);

		const restart = await startTimeoutWrapUpWithinDeadline(running, signal, {
			restart: restartForTimeoutWrapUp,
			stopStarted: async (current) => {
				try {
					await runtime.closeRunningSurface(current);
				} catch {
					current.timeoutKillFailed = true;
				}
			},
		});

		if (restart.kind === "cancelled")
			return { kind: "result", result: buildInteractiveCancellationResult(running) } satisfies WrapUpRestartOutcome;

		if (restart.kind === "timedOut") {
			return {
				kind: "result",
				result: buildInteractiveRestartTimeoutResult(running, restart.expiry),
			} satisfies WrapUpRestartOutcome;
		}

		running.timeoutWrapUpMode = true;

		return { kind: "continue" } satisfies WrapUpRestartOutcome;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);

		return {
			kind: "result",
			result: withTimeoutWrapUp(running, {
				name: running.name,
				task: running.task,
				summary: `The system interrupted this sub-agent for its time-limit wrap-up, but the wrap-up continuation failed to start: ${message}`,
				summarySource: "runtime",
				sessionFile: running.noSession ? undefined : running.sessionFile,
				exitCode: 1,
				elapsed: Math.floor((Date.now() - running.startTime) / 1000),
				error: message,
			}),
		} satisfies WrapUpRestartOutcome;
	}
}

export async function watchSubagentWithRuntime(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
) {
	let detached = false;

	try {
		while (true) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each generation must finish before the next restart decision.
			const outcome = await watchInteractiveGeneration(running, runtime, signal);

			if (outcome.kind === "result") return outcome.result;

			if (outcome.kind === "detached") {
				detached = true;

				return buildInteractiveDetachedResult(running);
			}

			if (signal.aborted) return buildInteractiveCancellationResult(running);

			// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
			const restart = await restartForWrapUpGeneration(running, runtime, signal);

			if (restart.kind === "result") return restart.result;
		}
	} finally {
		// WARNING: every generation's report at once, last: an old pane whose close failed can still write its own.
		collectChildRunUsage(running);

		// WARNING: a detached child still runs and still writes its session file and inbox.
		if (!detached) runtime.cleanupNoSessionSessionFile(running);
	}
}

function openInteractiveWrapUpWindow(
	running: RunningSubagent,
	closeSurface: CloseInteractiveSurface,
	wrapUp: DueTimeoutWrapUp,
) {
	running.timeoutWrapUp = wrapUp;

	const baseline = wrapUp.kind === "timeout" ? running.startTime : (running.lastProgressAt ?? running.startTime);

	running.timeoutWrapUpDeadlineAt = baseline + wrapUp.seconds * 1000;
	closeSurface(false);
}

function wrapUpRestartPending(running: RunningSubagent, signal: AbortSignal) {
	return Boolean(running.timeoutWrapUp) && !running.timeoutWrapUpMode && !running.timeoutExpiry && !signal.aborted;
}

function preferPollValue<T>(pollValue: T, exitSignalValue: T | undefined) {
	return pollValue ?? exitSignalValue;
}

function traceInteractivePoll(running: RunningSubagent, surface: string, pollResult: PollResult) {
	traceSubagentLaunch("interactive.watch.pollResult", {
		name: running.name,
		surface,
		sessionFile: running.sessionFile,
		reason: pollResult.reason,
		exitCode: pollResult.exitCode,
		outputTokens: pollResult.outputTokens,
		contextTokens: pollResult.contextTokens,
		completionReason: pollResult.completionReason,
		pingName: pollResult.ping?.name,
		pingMessage: pollResult.ping?.message,
		errorMessage: pollResult.errorMessage,
	});
}

async function buildInteractiveGenerationResult(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	pollResult: PollResult,
	exitSignal: PollResult | null | undefined,
	childPinged: boolean,
) {
	const { name, task, startTime, sessionFile } = running;
	const elapsed = Math.floor((Date.now() - startTime) / 1000);
	const { summary, summarySource } = getSummary(running, pollResult);
	const errorMessage = pollResult.reason === "error" ? pollResult.errorMessage : undefined;
	const finalContextUsage = resolveFinalContextUsage(running, pickFinalUsageSource(pollResult, exitSignal));
	const timeoutFields = recordTimeoutOutcome(running, childPinged);
	cleanupDoneSentinel(running);

	await closeSurfaceRecordingFailure(running, runtime);

	return {
		kind: "result",
		result: withTimeoutWrapUp(running, {
			name,
			task,
			summary,
			summarySource,
			sessionFile: running.noSession ? undefined : sessionFile,
			exitCode: timeoutFields.timedOut ? pollResult.exitCode || 1 : pollResult.exitCode,
			elapsed,
			outputTokens: preferPollValue(pollResult.outputTokens, exitSignal?.outputTokens),
			...finalContextUsage,
			...timeoutFields,
			ping: timeoutFields.timedOut ? undefined : preferPollValue(pollResult.ping, exitSignal?.ping),
			errorMessage,
		}),
	} satisfies InteractiveGenerationOutcome;
}

function buildInteractiveTimeoutExitResult(running: RunningSubagent, timeoutFields: TimeoutOutcomeFields) {
	const { summary, summarySource } = getSummary(running, { reason: "error", exitCode: 1 });

	return withTimeoutWrapUp(running, {
		name: running.name,
		task: running.task,
		summary,
		summarySource,
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		outputTokens: 0,
		...timeoutFields,
	});
}

async function handleInteractiveWatchError(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
	surface: string,
	errorMessage: string,
) {
	traceSubagentLaunch("interactive.watch.error", {
		name: running.name,
		surface,
		sessionFile: running.sessionFile,
		errorMessage,
		signalAborted: signal.aborted,
	});
	cleanupDoneSentinel(running);

	await closeSurfaceRecordingFailure(running, runtime);

	if (wrapUpRestartPending(running, signal)) return { kind: "restart" } satisfies InteractiveGenerationOutcome;

	const timeoutFields = recordTimeoutOutcome(running, false);

	if (timeoutFields.timedOut)
		return {
			kind: "result",
			result: buildInteractiveTimeoutExitResult(running, timeoutFields),
		} satisfies InteractiveGenerationOutcome;

	if (signal.aborted)
		return {
			kind: "result",
			result: buildInteractiveCancellationResult(running),
		} satisfies InteractiveGenerationOutcome;

	return {
		kind: "result",
		result: withTimeoutWrapUp(running, {
			name: running.name,
			task: running.task,
			summary: `Subagent error: ${errorMessage}`,
			summarySource: "runtime",
			exitCode: 1,
			elapsed: Math.floor((Date.now() - running.startTime) / 1000),
			outputTokens: 0,
			error: errorMessage,
		}),
	} satisfies InteractiveGenerationOutcome;
}

function waitForInteractiveGeneration(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
	surface: string,
	clock: { tick: () => void; dispose: () => void },
) {
	const detach = new AbortController();

	running.detachWatch = () => {
		clock.dispose();
		detach.abort();
	};

	return (runtime.waitForExit ?? waitForInteractiveExit)(surface, signal, {
		sessionFile: running.sessionFile,
		doneSentinelFile: running.doneSentinelFile,
		onTick: clock.tick,
		detach: detach.signal,
	});
}

async function finishForWrapUpRestartIfDue(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
	childPinged: boolean,
) {
	if (!wrapUpRestartPending(running, signal) || childPinged) {
		return false;
	}

	cleanupDoneSentinel(running);

	await closeSurfaceRecordingFailure(running, runtime);

	return true;
}

async function watchInteractiveGeneration(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
) {
	const surface = running.surface;

	if (!surface) throw new Error("watchSubagent called on a background agent (no surface)");

	const closeSurface: CloseInteractiveSurface = (abortOnFailure) =>
		void closeTimedOutSurface(running, runtime, abortOnFailure);

	let timeLimitClosedPane = false;

	const clock = createInteractiveDeadlineClock(
		running,
		() => {
			timeLimitClosedPane = true;
			closeSurface(true);
		},
		(wrapUp) => {
			timeLimitClosedPane = true;
			openInteractiveWrapUpWindow(running, closeSurface, wrapUp);
		},
	);

	let detached = false;

	try {
		traceSubagentLaunch("interactive.watch.start", {
			name: running.name,
			surface,
			sessionFile: running.sessionFile,
			signalAborted: signal.aborted,
		});

		const pollResult = await waitForInteractiveGeneration(running, runtime, signal, surface, clock);

		traceInteractivePoll(running, surface, pollResult);

		const exitSignal =
			pollResult.outputTokens === undefined ? consumeSubagentExitSignal(running.sessionFile) : undefined;

		const childPinged = childPingedBeforeTimeLimit(timeLimitClosedPane, pollResult, exitSignal);

		if (await finishForWrapUpRestartIfDue(running, runtime, signal, childPinged)) {
			return { kind: "restart" } satisfies InteractiveGenerationOutcome;
		}

		return await buildInteractiveGenerationResult(running, runtime, pollResult, exitSignal, childPinged);
	} catch (err: unknown) {
		if (err instanceof InteractiveWatchDetachedError) {
			detached = true;

			if (running.doneSentinelFile) forgetLauncherLink(running.doneSentinelFile);

			return { kind: "detached" } satisfies InteractiveGenerationOutcome;
		}

		return await handleInteractiveWatchError(
			running,
			runtime,
			signal,
			surface,
			err instanceof Error ? err.message : String(err),
		);
	} finally {
		running.detachWatch = undefined;
		clock.dispose();

		if (!detached) discardDeclaredWait(running);
	}
}

function buildInteractiveDetachedResult(running: RunningSubagent) {
	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary: "The parent session ended while this subagent kept running in its pane (parent-close-policy: continue).",
		summarySource: "runtime",
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 0,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		outputTokens: 0,
	};

	return result;
}

function buildInteractiveCancellationResult(running: RunningSubagent) {
	return withTimeoutWrapUp(running, {
		name: running.name,
		task: running.task,
		summary: "Subagent cancelled.",
		summarySource: "runtime",
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		outputTokens: 0,
		error: "cancelled",
	});
}

function getSummary(running: RunningSubagent, pollResult: PollResult) {
	if ((!running.noSession || running.timeoutWarnThreshold !== undefined) && existsSync(running.sessionFile)) {
		const output = findLastSubagentOutputWithSource(getNewEntries(running.sessionFile, running.launchEntryCount ?? 0));

		if (output) return output;
	}

	return {
		summary:
			pollResult.exitCode !== 0
				? `Sub-agent exited with code ${pollResult.exitCode}`
				: "Sub-agent exited without output",
		summarySource: "runtime",
	} satisfies SubagentOutput;
}

function cleanupDoneSentinel(running: RunningSubagent) {
	if (!running.doneSentinelFile) return;

	forgetLauncherLink(running.doneSentinelFile);

	try {
		rmSync(running.doneSentinelFile, { force: true });
		rmSync(getInteractiveProcessFile(running.doneSentinelFile), { force: true });
		rmSync(getSpawnedMarkerFile(running.doneSentinelFile), { force: true });
	} catch {}
}
