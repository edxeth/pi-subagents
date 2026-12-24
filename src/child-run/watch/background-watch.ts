import { existsSync } from "node:fs";
import { getTerminalAssistantSummary, shouldReapStableTerminalSummary } from "../../agents/titles.ts";
import { consumeSubagentExitSignal } from "../../mux.ts";
import { removeEphemeralSessionWhenChildEnds } from "../../session/ephemeral-session.ts";
import { hasRunOpenMarker } from "../run-open-marker.ts";
import { hasSubagentExitSidecar } from "../../session/exit-sidecar.ts";
import { getEntries, getEntryCount, readSessionEntryLike } from "../../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import {
	buildBackgroundAbortResult,
	buildBackgroundCancellationResult,
	buildBackgroundExitResult,
	buildBackgroundRestartTimeoutResult,
	buildBackgroundSpawnFailureResult,
	buildBackgroundUnconfirmedAbortResult,
	buildBackgroundWrapUpStartupFailure,
} from "../background-exit-summary.ts";
import { isRefusedSignalError, terminateBackgroundGeneration } from "../../process/background-shutdown.ts";
import { collectChildRunUsage } from "../../observe/child-run-usage.ts";
import { discardDeclaredWait, observeAnswerWait } from "../../observe/child-progress-observer.ts";
import { observeProgressSidecar, observeSessionGrowth } from "../../observe/child-progress-observer.ts";
import {
	type ProcessProbe,
	type ProcessTableReader,
	createProcessGroupInspector,
} from "../../process/process-group-liveness.ts";
import {
	TIMEOUT_KILL_CONFIRM_MS,
	TIMEOUT_KILL_ESCALATION_MS,
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	getSubagentNextDeadlineAt,
} from "../timeout/timeout-budget.ts";
import { startTimeoutWrapUpWithinDeadline } from "../timeout/timeout-restart.ts";

export interface BackgroundWatchRuntime {
	cleanupNoSessionSessionFile(running: RunningSubagent): void;
	terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void;
	restartForTimeoutWrapUp?(running: RunningSubagent, signal: AbortSignal): Promise<void>;
}

export interface BackgroundWatchOptions {
	timeoutKillEscalationMs?: number;
	hostedExitReportGraceMs?: number;
	processProbe?: ProcessProbe;
	readProcessTable?: ProcessTableReader;
	onPoll?: () => void;
}

const HOSTED_EXIT_REPORT_GRACE_MS = 5000;

const UNCONFIRMED_GROUP_STOP_MESSAGE =
	"the interrupted child's process group could not be confirmed stopped, so no replacement was started.";

type BackgroundGenerationOutcome =
	| { kind: "restart" }
	| { kind: "detached" }
	| { kind: "result"; result: SubagentResult };

function buildBackgroundDetachedResult(running: RunningSubagent) {
	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary: "The parent session ended while this subagent kept running (parent-close-policy: continue).",
		summarySource: "runtime",
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 0,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		outputTokens: 0,
	};

	return result;
}

function terminateChildProcessGroup(running: RunningSubagent, signal: NodeJS.Signals) {
	const child = running.childProcess;

	if (!child?.pid) return;

	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

function shouldRestartForWrapUp(running: RunningSubagent, signalAborted: boolean, exitReason?: string) {
	return (
		Boolean(running.timeoutWrapUp) &&
		!running.timeoutWrapUpMode &&
		!running.timeoutExpiry &&
		!signalAborted &&
		exitReason !== "ping"
	);
}

function createTerminalSummaryReaper(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	terminalGraceMs: number,
	generationEntryCount: number,
) {
	let terminalSummary: string | null = null;
	let terminalSeenAt = 0;

	return () => {
		try {
			if (!shouldReapStableTerminalSummary(running)) return;

			if (hasRunOpenMarker(running.sessionFile)) {
				terminalSummary = null;
				terminalSeenAt = 0;

				return;
			}

			const summary = getTerminalAssistantSummary(
				getEntries(running.sessionFile).slice(generationEntryCount).map(readSessionEntryLike),
			);

			if (!summary) {
				terminalSummary = null;
				terminalSeenAt = 0;

				return;
			}

			if (summary !== terminalSummary) {
				terminalSummary = summary;
				terminalSeenAt = Date.now();

				return;
			}

			if (Date.now() - terminalSeenAt < terminalGraceMs) return;
			// WARNING: record before signalling: the exit callback may run synchronously.
			running.terminalSummaryReaped = true;
			runtime.terminateBackgroundChildProcess(running, "SIGTERM");
		} catch {}
	};
}

export async function watchBackgroundSubagentWithRuntime(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions = {},
) {
	const result = await watchBackgroundSubagentUntilFinal(running, runtime, signal, options);

	if (running.backgroundHostFallback) result.backgroundHostFallback = running.backgroundHostFallback;

	return result;
}

async function watchBackgroundSubagentUntilFinal(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
) {
	let generationEntryCount = running.launchEntryCount ?? 0;
	const detach = new AbortController();
	let handedOffRestart: Promise<BackgroundWrapUpOutcome> | undefined;
	// WARNING: one detach for the whole watch: a parent exit during a wrap-up restart must not let the next generation arm.
	running.detachWatch = () => detach.abort();

	try {
		while (true) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each generation must finish before the next restart decision.
			const outcome = await watchBackgroundGeneration(
				running,
				runtime,
				signal,
				options,
				generationEntryCount,
				detach.signal,
			);

			if (outcome.kind === "result") return outcome.result;

			if (outcome.kind === "detached") return buildBackgroundDetachedResult(running);

			if (signal.aborted) return buildBackgroundCancellationResult(running);

			generationEntryCount = existsSync(running.sessionFile) ? getEntryCount(running.sessionFile) : 0;

			// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
			const restarting = continueBackgroundWrapUpGeneration(running, runtime, signal, options, detach.signal);
			// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
			const wrapUp = await Promise.race([restarting, untilAborted(detach.signal)]);

			if (!wrapUp) {
				handedOffRestart = restarting;

				return buildBackgroundDetachedResult(running);
			}

			if (wrapUp.kind === "result") return wrapUp.result;

			running.timeoutWrapUpMode = true;
		}
	} finally {
		running.detachWatch = undefined;
		collectChildRunUsage(running);

		if (!detach.signal.aborted) runtime.cleanupNoSessionSessionFile(running);
		else if (running.noSession) leaveEphemeralSessionToChild(running, runtime, handedOffRestart);
	}
}

type BackgroundWrapUpOutcome = { kind: "continue" } | { kind: "result"; result: SubagentResult };

function untilAborted(signal: AbortSignal) {
	return new Promise<undefined>((resolve) => {
		if (signal.aborted) resolve(undefined);
		else signal.addEventListener("abort", () => resolve(undefined), { once: true });
	});
}

// WARNING: a detached child still runs and writes its session file; this process removes it only if it outlives the child.
function leaveEphemeralSessionToChild(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	restart: Promise<BackgroundWrapUpOutcome> | undefined,
) {
	if (!restart) {
		removeEphemeralSessionWhenChildEnds(running.sessionFile, running.childProcess);

		return;
	}

	void restart.then((outcome) => {
		if (outcome.kind !== "continue") return runtime.cleanupNoSessionSessionFile(running);

		return removeEphemeralSessionWhenChildEnds(running.sessionFile, running.childProcess);
	});
}

async function continueBackgroundWrapUpGeneration(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
	detached: AbortSignal,
) {
	try {
		if (!runtime.restartForTimeoutWrapUp) {
			throw new Error("Timeout wrap-up restart is unavailable.");
		}

		const restartForTimeoutWrapUp = runtime.restartForTimeoutWrapUp.bind(runtime);

		// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
		const restart = await startTimeoutWrapUpWithinDeadline(running, signal, {
			restart: restartForTimeoutWrapUp,
			stopStarted: (current) =>
				terminateBackgroundGeneration(
					current,
					runtime,
					options.timeoutKillEscalationMs ?? TIMEOUT_KILL_ESCALATION_MS,
					createProcessGroupInspector(options),
				),
			handedOff: detached,
		});

		if (restart.kind === "cancelled")
			return { kind: "result", result: buildBackgroundCancellationResult(running) } satisfies BackgroundWrapUpOutcome;

		if (restart.kind === "timedOut") {
			return {
				kind: "result",
				result: buildBackgroundRestartTimeoutResult(running, restart.expiry),
			} satisfies BackgroundWrapUpOutcome;
		}

		return { kind: "continue" } satisfies BackgroundWrapUpOutcome;
	} catch (error) {
		return {
			kind: "result",
			result: buildBackgroundWrapUpStartupFailure(running, error instanceof Error ? error.message : String(error)),
		} satisfies BackgroundWrapUpOutcome;
	}
}

function watchBackgroundGeneration(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
	generationEntryCount: number,
	detached: AbortSignal,
) {
	const child = running.childProcess;

	if (!child) throw new Error("A background watch needs a launched child process.");
	running.terminalSummaryReaped = false;
	const processGroupPid = child.pid;
	const terminalGraceMs = 1000;
	const killEscalationMs = options.timeoutKillEscalationMs ?? TIMEOUT_KILL_ESCALATION_MS;
	const groupInspector = createProcessGroupInspector(options);

	const observeSession = (now: number) => {
		const sessionReadable =
			observeSessionGrowth(running, now) && (!running.noSession || running.timeoutWarnThreshold !== undefined);

		observeProgressSidecar(running, now);
		observeAnswerWait(running, now);

		return sessionReadable;
	};

	return new Promise<BackgroundGenerationOutcome>((resolve) => {
		let settled = false;
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		let groupExitPoll: ReturnType<typeof setInterval> | undefined;
		let abortKillTimer: ReturnType<typeof setTimeout> | undefined;
		let cleanupDeadlineTimer: ReturnType<typeof setTimeout> | undefined;
		let exited: { code: number | null; exitSignal: ReturnType<typeof consumeSubagentExitSignal> } | undefined;

		const cleanup = () => {
			clearInterval(pollInterval);

			if (deadlineTimer) clearTimeout(deadlineTimer);

			if (groupExitPoll) clearInterval(groupExitPoll);

			if (abortKillTimer) clearTimeout(abortKillTimer);

			if (cleanupDeadlineTimer) clearTimeout(cleanupDeadlineTimer);

			if (running.timeoutKillTimer) {
				clearTimeout(running.timeoutKillTimer);
				running.timeoutKillTimer = undefined;
			}

			signal.removeEventListener("abort", onAbort);
			detached.removeEventListener("abort", onDetach);
			child.removeListener("exit", onExit);
			child.removeListener("error", onError);
		};

		const finish = (outcome: BackgroundGenerationOutcome) => {
			if (settled) return;
			settled = true;
			cleanup();

			if (outcome.kind !== "detached") discardDeclaredWait(running);
			resolve(outcome);
		};

		// WARNING: the referenced poll keeps a `pi -p` parent alive; at its exit a `continue` child is let go, unpolled and unlimited.
		const onDetach = () => finish({ kind: "detached" });

		const killUnlessStopped = (kill: () => void) => {
			if (!settled && processGroupPid && !groupInspector.knownStopped(processGroupPid)) kill();
		};

		const armCleanupDeadline = () => {
			if (cleanupDeadlineTimer || !processGroupPid) return;
			cleanupDeadlineTimer = setTimeout(onCleanupDeadline, killEscalationMs + TIMEOUT_KILL_CONFIRM_MS);
			cleanupDeadlineTimer.unref?.();
		};

		const beginKill = () => {
			if (!running.timeoutKillTimer) {
				running.timeoutKillTimer = setTimeout(() => {
					running.timeoutKillTimer = undefined;
					killUnlessStopped(() => runtime.terminateBackgroundChildProcess(running, "SIGKILL"));
				}, killEscalationMs);
				running.timeoutKillTimer.unref?.();
			}

			armCleanupDeadline();
			runtime.terminateBackgroundChildProcess(running, "SIGTERM");
		};

		const onAbort = () => {
			terminateChildProcessGroup(running, "SIGTERM");
			abortKillTimer = setTimeout(
				() => killUnlessStopped(() => terminateChildProcessGroup(running, "SIGKILL")),
				killEscalationMs,
			);
			abortKillTimer.unref?.();
			armCleanupDeadline();
		};

		const enforceTimeoutBudget = (now: number) => {
			const expired = checkSubagentTimeout(running, now);

			if (!expired) return false;

			if (hasSubagentExitSidecar(running.sessionFile)) return false;
			running.timeoutExpiry = expired;

			if (!running.timeoutKillTimer) beginKill();

			return true;
		};

		const enforceTimeoutWrapUp = (now: number) => {
			const due = checkSubagentTimeoutWrapUp(running, now);

			if (!due || running.timeoutWrapUpMode) return false;

			if (hasSubagentExitSidecar(running.sessionFile)) return false;
			running.timeoutWrapUp = due;
			const baseline = due.kind === "timeout" ? running.startTime : (running.lastProgressAt ?? running.startTime);
			running.timeoutWrapUpDeadlineAt = baseline + due.seconds * 1000;
			beginKill();

			return true;
		};

		const checkTimeoutDeadlines = (now: number) => {
			if (enforceTimeoutBudget(now)) return;
			enforceTimeoutWrapUp(now);
		};

		const armDeadlineTimer = () => {
			if (deadlineTimer) clearTimeout(deadlineTimer);
			const deadlineAt = getSubagentNextDeadlineAt(running);

			if (deadlineAt === undefined || settled) {
				deadlineTimer = undefined;

				return;
			}

			deadlineTimer = setTimeout(
				() => {
					deadlineTimer = undefined;
					const now = Date.now();
					observeSession(now);
					checkTimeoutDeadlines(now);
					armDeadlineTimer();
				},
				Math.max(1, deadlineAt - Date.now()),
			);
			deadlineTimer.unref?.();
		};

		const reapTerminalSummary = createTerminalSummaryReaper(running, runtime, terminalGraceMs, generationEntryCount);

		let deadGroupSeenAt: number | undefined;

		const awaitingHostedExitReport = (now: number) => {
			if (!running.hostedTerminal || child.exitCode !== null || child.signalCode !== null) return false;
			deadGroupSeenAt ??= now;

			return now - deadGroupSeenAt < (options.hostedExitReportGraceMs ?? HOSTED_EXIT_REPORT_GRACE_MS);
		};

		const pollSawDeadGroup = () => {
			if (processGroupPid && !groupInspector.groupExists(processGroupPid)) {
				if (exited) return true;

				if (awaitingHostedExitReport(Date.now())) return true;
				finalizeExit(child.exitCode, consumeSubagentExitSignal(running.sessionFile));

				return true;
			}

			return false;
		};

		const deadlineHold = () => Boolean(running.timeoutExpiry || (running.timeoutWrapUp && !running.timeoutWrapUpMode));

		const pollOnce = () => {
			const now = Date.now();
			const sessionReadable = observeSession(now);
			checkTimeoutDeadlines(now);
			armDeadlineTimer();

			if (pollSawDeadGroup()) return;

			if (deadlineHold()) return;

			if (!sessionReadable) return;

			reapTerminalSummary();
		};

		const pollInterval = setInterval(() => {
			pollOnce();
			options.onPoll?.();
		}, 1000);

		const finalizeExit = (code: number | null, exitSignal: ReturnType<typeof consumeSubagentExitSignal>) => {
			if (shouldRestartForWrapUp(running, signal.aborted, exitSignal?.reason)) {
				finish({ kind: "restart" });

				return;
			}

			if (signal.aborted) {
				finish({ kind: "result", result: buildBackgroundAbortResult(running, code, exitSignal) });

				return;
			}

			finish({ kind: "result", result: buildBackgroundExitResult(running, code, exitSignal) });
		};

		const runtimeOwnsExit = () =>
			Boolean(running.timeoutExpiry) || Boolean(running.timeoutWrapUp && !running.timeoutWrapUpMode) || signal.aborted;

		const finalizeUnconfirmedGroup = (
			code: number | null,
			exitSignal: ReturnType<typeof consumeSubagentExitSignal>,
		) => {
			running.timeoutKillFailed = true;

			if (signal.aborted) {
				finish({ kind: "result", result: buildBackgroundUnconfirmedAbortResult(running, code, exitSignal) });

				return;
			}

			if (shouldRestartForWrapUp(running, signal.aborted, exitSignal?.reason)) {
				finish({
					kind: "result",
					result: buildBackgroundWrapUpStartupFailure(running, UNCONFIRMED_GROUP_STOP_MESSAGE),
				});

				return;
			}

			finalizeExit(code, exitSignal);
		};

		const exitedOrCurrentState = () =>
			exited ?? { code: child.exitCode, exitSignal: consumeSubagentExitSignal(running.sessionFile) };

		const onCleanupDeadline = () => {
			cleanupDeadlineTimer = undefined;

			if (settled) return;

			if (processGroupPid && groupInspector.knownStopped(processGroupPid)) {
				if (exited) finalizeExit(exited.code, exited.exitSignal);

				return;
			}

			const captured = exitedOrCurrentState();
			finalizeUnconfirmedGroup(captured.code, captured.exitSignal);
		};

		const armGroupExitWaiter = (groupPid: number) => {
			let checking = false;

			const checkGroup = async () => {
				if (await groupInspector.mayHaveLiveMembers(groupPid)) return;

				if (!settled && exited) finalizeExit(exited.code, exited.exitSignal);
			};

			groupExitPoll = setInterval(() => {
				if (checking) return;
				checking = true;
				void checkGroup().finally(() => {
					checking = false;
				});
			}, 25);
			groupExitPoll.unref?.();
		};

		const onExit = (code: number | null) => {
			const exitSignal = consumeSubagentExitSignal(running.sessionFile);

			if (runtimeOwnsExit() && processGroupPid && !groupInspector.knownStopped(processGroupPid)) {
				exited = { code, exitSignal };
				armCleanupDeadline();
				armGroupExitWaiter(processGroupPid);

				return;
			}

			finalizeExit(code, exitSignal);
		};

		const onError = (error: Error) => {
			if (isRefusedSignalError(error)) {
				pollSawDeadGroup();

				return;
			}

			finish({ kind: "result", result: buildBackgroundSpawnFailureResult(running, error) });
		};

		signal.addEventListener("abort", onAbort, { once: true });
		detached.addEventListener("abort", onDetach, { once: true });
		child.once("exit", onExit);
		child.on("error", onError);
		armDeadlineTimer();
	});
}
