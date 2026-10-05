import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { traceSubagentLaunch } from "../launch/trace.ts";
import type { PollResult } from "../mux/poll.ts";
import { isZellijSurfaceLive } from "../mux/zellij-runtime.ts";
import { consumeSubagentExitSignal, getMuxBackend, pollForExit } from "../mux.ts";
import { hasSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { getInteractiveProcessFile } from "../session/interactive-process.ts";
import {
	findLastSubagentOutputWithSource,
	getEntryCount,
	getNewEntries,
	type SubagentOutput,
} from "../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import { resolveFinalContextUsage } from "./final-context-usage.ts";
import {
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	type DueTimeoutWrapUp,
	type ExpiredTimeoutBudget,
	getSubagentNextDeadlineAt,
	hasChildProgress,
	observeSubagentProgress,
} from "./timeout-budget.ts";
import { startTimeoutWrapUpWithinDeadline } from "./timeout-restart.ts";
import { withTimeoutWrapUp, writeTimeoutVerdict } from "./timeout-result.ts";

export interface InteractiveWatchRuntime {
	cleanupNoSessionSessionFile(running: RunningSubagent): void;
	closeRunningSurface(running: RunningSubagent): Promise<void>;
	restartForTimeoutWrapUp?(running: RunningSubagent, signal: AbortSignal): Promise<void>;
	pollForExit?: typeof pollForExit;
}

type TimeoutOutcomeFields = Pick<
	SubagentResult,
	"timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed"
>;

type InteractiveGenerationOutcome = { kind: "restart" } | { kind: "result"; result: SubagentResult };

/**
 * Kill a pane child by closing the surface that owns it.
 *
 * A pane child has no pid here, so this is the only lever, and a close that
 * fails silently would leave the runaway alive while the parent is told it was
 * killed. Retrying and recording the failure is the closest equivalent to the
 * background path's SIGTERM/SIGKILL escalation.
 */
/** Backoff before a close retry: the first attempt fires immediately, later
 * attempts wait before reclosing. */
async function waitForCloseBackoff(backoffMs: readonly number[], attempt: number): Promise<void> {
	if (backoffMs[attempt] > 0) await new Promise((resolve) => setTimeout(resolve, backoffMs[attempt]));
}

async function closeTimedOutSurface(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	abortOnFailure: boolean,
): Promise<boolean> {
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

	// Every attempt failed, so the pane may still be alive. The parent must not
	// be handed a flat "was killed" for a child that might still be running, and
	// the watcher must not keep polling a surface that will not die.
	running.timeoutKillFailed = true;

	if (abortOnFailure) running.abortController?.abort();

	return false;
}

function buildInteractiveRestartTimeoutResult(running: RunningSubagent, expiry: ExpiredTimeoutBudget): SubagentResult {
	const { summary, summarySource } = getSummary(running, { reason: "error", exitCode: 1 });
	const timeoutFields = recordTimeoutOutcome(running);

	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary,
		summarySource,
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		outputTokens: 0,
		...timeoutFields,
	};

	if (!timeoutFields.timedOut) {
		result.timedOut = expiry.kind;
		result.timedOutAfter = expiry.seconds;
	}

	return withTimeoutWrapUp(running, result);
}

/**
 * Choose which signal describes the finished child. The poll result is the
 * authoritative exit record, so it must never be dropped just because it
 * carries no context counts.
 */
export function pickFinalUsageSource(
	pollResult: PollResult,
	exitSignal: PollResult | null | undefined,
): PollResult | null | undefined {
	return pollResult.contextTokens === undefined ? (exitSignal ?? pollResult) : pollResult;
}

/**
 * Record a timeout kill and return the fields the result carries, or nothing
 * when no budget was spent.
 *
 * Only a ping outranks the kill here. Closing the pane makes the child's Pi
 * process publish an ordinary `done` on its way out, so treating that as the
 * child's own verdict would erase every timeout the runtime just enforced.
 */
function recordTimeoutOutcome(running: RunningSubagent, pollResult?: PollResult): TimeoutOutcomeFields {
	const expiry = running.timeoutExpiry;

	if (!expiry) return {};

	if (pollResult?.reason === "ping") return {};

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

/** Start the report-only wrap-up continuation for an interactive child. The
 * restart itself is bounded by the wrap-up deadline; any failure to start it
 * becomes the sub-agent's final failure result. */
async function restartForWrapUpGeneration(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
): Promise<WrapUpRestartOutcome> {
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

		if (restart.kind === "cancelled") return { kind: "result", result: buildInteractiveCancellationResult(running) };

		if (restart.kind === "timedOut") {
			return { kind: "result", result: buildInteractiveRestartTimeoutResult(running, restart.expiry) };
		}

		running.timeoutWrapUpMode = true;

		return { kind: "continue" };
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
		};
	}
}

export async function watchSubagentWithRuntime(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
): Promise<SubagentResult> {
	try {
		while (true) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each generation must finish before the next restart decision.
			const outcome = await watchInteractiveGeneration(running, runtime, signal);

			if (outcome.kind === "result") return outcome.result;

			if (signal.aborted) return buildInteractiveCancellationResult(running);

			// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
			const restart = await restartForWrapUpGeneration(running, runtime, signal);

			if (restart.kind === "result") return restart.result;
		}
	} finally {
		runtime.cleanupNoSessionSessionFile(running);
	}
}

async function watchInteractiveGeneration(
	running: RunningSubagent,
	runtime: InteractiveWatchRuntime,
	signal: AbortSignal,
): Promise<InteractiveGenerationOutcome> {
	const { name, task, startTime, sessionFile } = running;
	const surface = running.surface;

	if (!surface) throw new Error("watchSubagent called on a background agent (no surface)");
	let deadlineTimer: ReturnType<typeof setTimeout> | undefined;

	const updateStats = () => {
		const now = Date.now();

		try {
			if (existsSync(sessionFile)) {
				const stat = statSync(sessionFile);
				const previousEntries = running.entries ?? 0;
				const entries = getEntryCount(sessionFile);

				// Only the child's own output restarts the idle clock; a prompt the
				// runtime wrote into the session is not child progress.
				const produced =
					entries > previousEntries ? hasChildProgress(getNewEntries(sessionFile, previousEntries)) : false;

				observeSubagentProgress(running, stat.size, now, produced);
				running.entries = entries;
			}
		} catch {}

		const expired = checkSubagentTimeout(running, now);

		if (expired) {
			noteExpiredDeadline(expired);

			return;
		}

		const wrapUp = checkSubagentTimeoutWrapUp(running, now);

		if (wrapUp && !running.timeoutWrapUpMode && !hasSubagentExitSidecar(running.sessionFile)) {
			noteTimeoutWrapUp(wrapUp);
		}

		armDeadlineTimer();
	};

	const armDeadlineTimer = () => {
		if (deadlineTimer) clearTimeout(deadlineTimer);
		const deadlineAt = getSubagentNextDeadlineAt(running);

		if (deadlineAt === undefined) {
			deadlineTimer = undefined;

			return;
		}

		deadlineTimer = setTimeout(
			() => {
				deadlineTimer = undefined;
				updateStats();
			},
			Math.max(1, deadlineAt - Date.now()),
		);
		deadlineTimer.unref?.();
	};

	// A child that already published its own outcome finished on its own
	// terms; the deadline it crossed while exiting is not a runaway.
	const noteExpiredDeadline = (expired: ExpiredTimeoutBudget): boolean => {
		if (hasSubagentExitSidecar(running.sessionFile)) return true;
		running.timeoutExpiry = expired;
		void closeTimedOutSurface(running, runtime, true);
		armDeadlineTimer();

		return true;
	};

	const noteTimeoutWrapUp = (wrapUp: DueTimeoutWrapUp): void => {
		running.timeoutWrapUp = wrapUp;

		const baseline = wrapUp.kind === "timeout" ? running.startTime : (running.lastProgressAt ?? running.startTime);

		running.timeoutWrapUpDeadlineAt = baseline + wrapUp.seconds * 1000;
		void closeTimedOutSurface(running, runtime, false);
	};

	armDeadlineTimer();

	try {
		traceSubagentLaunch("interactive.watch.start", {
			name,
			surface,
			sessionFile,
			signalAborted: signal.aborted,
		});

		const pollResult =
			getMuxBackend() === "zellij"
				? await pollForZellijFiles(running, signal, updateStats)
				: await (runtime.pollForExit ?? pollForExit)(surface, signal, {
						interval: 1000,
						sessionFile,
						doneSentinelFile: running.doneSentinelFile,
						onTick: updateStats,
					});

		traceSubagentLaunch("interactive.watch.pollResult", {
			name,
			surface,
			sessionFile,
			reason: pollResult.reason,
			exitCode: pollResult.exitCode,
			outputTokens: pollResult.outputTokens,
			contextTokens: pollResult.contextTokens,
			completionReason: pollResult.completionReason,
			pingName: pollResult.ping?.name,
			pingMessage: pollResult.ping?.message,
			errorMessage: pollResult.errorMessage,
		});
		const exitSignal = pollResult.outputTokens === undefined ? consumeSubagentExitSignal(sessionFile) : undefined;

		if (
			running.timeoutWrapUp &&
			!running.timeoutWrapUpMode &&
			!running.timeoutExpiry &&
			!signal.aborted &&
			pollResult.reason !== "ping" &&
			exitSignal?.reason !== "ping"
		) {
			cleanupDoneSentinel(running);

			try {
				await runtime.closeRunningSurface(running);
			} catch {}

			return { kind: "restart" };
		}

		const elapsed = Math.floor((Date.now() - startTime) / 1000);
		const { summary, summarySource } = getSummary(running, pollResult);
		const errorMessage = pollResult.reason === "error" ? pollResult.errorMessage : undefined;
		const finalContextUsage = resolveFinalContextUsage(running, pickFinalUsageSource(pollResult, exitSignal));
		const timeoutFields = recordTimeoutOutcome(running, pollResult);
		cleanupDoneSentinel(running);

		try {
			await runtime.closeRunningSurface(running);
		} catch {}

		return {
			kind: "result",
			result: withTimeoutWrapUp(running, {
				name,
				task,
				summary,
				summarySource,
				sessionFile: running.noSession ? undefined : sessionFile,
				// A pane closed by the runtime still reports a clean exit; a killed
				// runaway must never be filed as a success.
				exitCode: timeoutFields.timedOut ? pollResult.exitCode || 1 : pollResult.exitCode,
				elapsed,
				outputTokens: pollResult.outputTokens ?? exitSignal?.outputTokens,
				...finalContextUsage,
				...timeoutFields,
				ping: pollResult.ping ?? exitSignal?.ping,
				errorMessage,
			}),
		};
	} catch (err: unknown) {
		const errorMessage = err instanceof Error ? err.message : String(err);
		traceSubagentLaunch("interactive.watch.error", {
			name,
			surface,
			sessionFile,
			errorMessage,
			signalAborted: signal.aborted,
		});
		cleanupDoneSentinel(running);

		try {
			await runtime.closeRunningSurface(running);
		} catch {}

		if (running.timeoutWrapUp && !running.timeoutWrapUpMode && !running.timeoutExpiry && !signal.aborted) {
			return { kind: "restart" };
		}

		// A spent budget explains the failed poll: the watcher closed the surface
		// out from under it. Reporting "cancelled" or a raw surface error here
		// would hide the only fact the parent needs.
		const timeoutFields = recordTimeoutOutcome(running);

		if (timeoutFields.timedOut) {
			const { summary, summarySource } = getSummary(running, { reason: "error", exitCode: 1 });

			return {
				kind: "result",
				result: withTimeoutWrapUp(running, {
					name,
					task,
					summary,
					summarySource,
					sessionFile: running.noSession ? undefined : sessionFile,
					exitCode: 1,
					elapsed: Math.floor((Date.now() - startTime) / 1000),
					outputTokens: 0,
					...timeoutFields,
				}),
			};
		}

		if (signal.aborted) {
			return { kind: "result", result: buildInteractiveCancellationResult(running) };
		}

		return {
			kind: "result",
			result: withTimeoutWrapUp(running, {
				name,
				task,
				summary: `Subagent error: ${errorMessage}`,
				summarySource: "runtime",
				exitCode: 1,
				elapsed: Math.floor((Date.now() - startTime) / 1000),
				outputTokens: 0,
				error: errorMessage,
			}),
		};
	} finally {
		if (deadlineTimer) clearTimeout(deadlineTimer);
	}
}

function buildInteractiveCancellationResult(running: RunningSubagent): SubagentResult {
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

function getSummary(running: RunningSubagent, pollResult: PollResult): SubagentOutput {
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
	};
}

async function pollForZellijFiles(
	running: RunningSubagent,
	signal: AbortSignal,
	onTick: () => void,
): Promise<PollResult> {
	while (!signal.aborted) {
		const exit = consumeSubagentExitSignal(running.sessionFile);

		if (exit) return exit;

		if (running.doneSentinelFile && existsSync(running.doneSentinelFile)) {
			const match = readFileSync(running.doneSentinelFile, "utf8").match(/__SUBAGENT_DONE_(\d+)__/);

			if (match) return { reason: "sentinel", exitCode: Number(match[1]) };
		}

		if (
			running.zellijTarget &&
			running.surface &&
			// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: liveness is re-probed once per interval.
			!(await isZellijSurfaceLive(running.zellijTarget, running.surface))
		) {
			return {
				reason: "error",
				exitCode: 1,
				errorMessage: "Zellij child pane exited without a completion signal.",
			};
		}

		onTick();
		// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: each tick follows the previous interval.
		await waitForPoll(1000, signal);
	}

	throw new Error("Aborted while waiting for subagent to finish");
}

function waitForPoll(interval: number, signal: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			reject(new Error("Aborted"));
		};

		const timer = setTimeout(() => {
			signal.removeEventListener("abort", abort);
			resolve();
		}, interval);

		signal.addEventListener("abort", abort, { once: true });
	});
}

function cleanupDoneSentinel(running: RunningSubagent): void {
	if (!running.doneSentinelFile) return;

	try {
		rmSync(running.doneSentinelFile, { force: true });
		rmSync(getInteractiveProcessFile(running.doneSentinelFile), { force: true });
	} catch {}
}
