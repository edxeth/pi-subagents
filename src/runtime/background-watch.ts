import { existsSync } from "node:fs";
import { getTerminalAssistantSummary, shouldReapStableTerminalSummary } from "../agents/titles.ts";
import { consumeSubagentExitSignal } from "../mux.ts";
import { hasRunOpenMarker } from "../session/run-open-marker.ts";
import { hasSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { getEntries, getEntryCount, readSessionEntryLike } from "../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import {
	buildBackgroundAbortResult,
	buildBackgroundCancellationResult,
	buildBackgroundExitResult,
	buildBackgroundRestartTimeoutResult,
	buildBackgroundSpawnFailureResult,
	buildBackgroundUnconfirmedAbortResult,
	buildBackgroundWrapUpStartupFailure,
} from "./background-exit-summary.ts";
import { isRefusedSignalError, terminateBackgroundGeneration } from "./background-shutdown.ts";
import {
	discardDeclaredWait,
	observeAnswerWait,
	observeProgressSidecar,
	observeSessionGrowth,
} from "./child-progress-observer.ts";
import { type ProcessProbe, type ProcessTableReader, createProcessGroupInspector } from "./process-group-liveness.ts";
import {
	TIMEOUT_KILL_CONFIRM_MS,
	TIMEOUT_KILL_ESCALATION_MS,
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	getSubagentNextDeadlineAt,
} from "./timeout-budget.ts";
import { startTimeoutWrapUpWithinDeadline } from "./timeout-restart.ts";

export interface BackgroundWatchRuntime {
	cleanupNoSessionSessionFile(running: RunningSubagent): void;
	terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void;
	restartForTimeoutWrapUp?(running: RunningSubagent, signal: AbortSignal): Promise<void>;
}

export interface BackgroundWatchOptions {
	/** Grace before a timeout kill escalates to SIGKILL. Injectable for tests. */
	timeoutKillEscalationMs?: number;
	/** How long a hosted child's exit report may follow the end of its group. Injectable for tests. */
	hostedExitReportGraceMs?: number;
	processProbe?: ProcessProbe;
	/** Reads the process table with `ps`. Injectable for tests. */
	readProcessTable?: ProcessTableReader;
}

/**
 * A background child that a herdr-core terminal hosts reports its exit through hc a moment after its process group
 * ends (src/mux/herdr-core-process.ts): the exit code and the output tail come with that report. A group seen gone
 * waits this long for it before the watch ends without them.
 */
const HOSTED_EXIT_REPORT_GRACE_MS = 5000;

const UNCONFIRMED_GROUP_STOP_MESSAGE =
	"the interrupted child's process group could not be confirmed stopped, so no replacement was started.";

type BackgroundGenerationOutcome = { kind: "restart" } | { kind: "result"; result: SubagentResult };

function terminateChildProcessGroup(running: RunningSubagent, signal: NodeJS.Signals): void {
	const child = running.childProcess;

	if (!child?.pid) return;

	try {
		process.kill(-child.pid, signal);
	} catch {
		child.kill(signal);
	}
}

/**
 * Wrap-up restart policy: a soft-deadline wrap-up that has not degraded to
 * wrap-up mode and has no hard expiry reruns the child for its report. A
 * child-initiated ping (exit signals carry one) still asks the parent for
 * help instead of restarting.
 */
function shouldRestartForWrapUp(running: RunningSubagent, signalAborted: boolean, exitReason?: string): boolean {
	return (
		Boolean(running.timeoutWrapUp) &&
		!running.timeoutWrapUpMode &&
		!running.timeoutExpiry &&
		!signalAborted &&
		exitReason !== "ping"
	);
}

/** Watch a session-bearing child for a stable terminal report and terminate
 * it once that report stops changing: the child finished its answer but
 * never exited. Only entries from `generationEntryCount` on count: those the
 * watched generation wrote. Returns the poll callback; holds the stability state. */
function createTerminalSummaryReaper(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	terminalGraceMs: number,
	generationEntryCount: number,
): () => void {
	let terminalSummary: string | null = null;
	let terminalSeenAt = 0;

	return () => {
		try {
			if (!shouldReapStableTerminalSummary(running)) return;

			// A child whose run is open ended a turn, not its run: it holds for its own children (ticket 15), or it
			// answers a report Pi queued while that turn streamed (issue 17).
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
			// Record before signalling: the exit callback may run synchronously.
			running.terminalSummaryReaped = true;
			runtime.terminateBackgroundChildProcess(running, "SIGTERM");
		} catch {}
	};
}

/**
 * Watch a background subagent until it exits. Listens for the child process
 * exit event, polls the session file for widget updates, and handles abort.
 */
export async function watchBackgroundSubagentWithRuntime(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions = {},
): Promise<SubagentResult> {
	const result = await watchBackgroundSubagentUntilFinal(running, runtime, signal, options);

	// The last generation (a launch, resume or wrap-up run) tells the parent it had no herdr-core terminal.
	if (running.backgroundHostFallback) result.backgroundHostFallback = running.backgroundHostFallback;

	return result;
}

async function watchBackgroundSubagentUntilFinal(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
): Promise<SubagentResult> {
	// Where the watched generation's transcript starts. A wrap-up continuation resumes the same transcript,
	// whose last message can be the interrupted generation's text, and writes nothing until its own run
	// starts; that old text is no report of the continuation (ticket 22). `launchEntryCount` stays the
	// run's start, from which the result still recovers earlier generations' output.
	let generationEntryCount = running.launchEntryCount ?? 0;

	try {
		while (true) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each generation must finish before the next restart decision.
			const outcome = await watchBackgroundGeneration(running, runtime, signal, options, generationEntryCount);

			if (outcome.kind === "result") return outcome.result;

			if (signal.aborted) return buildBackgroundCancellationResult(running);

			// Counted before the continuation spawns: the interrupted generation is proven stopped by now.
			generationEntryCount = existsSync(running.sessionFile) ? getEntryCount(running.sessionFile) : 0;

			// oxlint-disable-next-line eslint/no-await-in-loop -- The wrap-up restart must settle before the next generation is watched.
			const wrapUp = await continueBackgroundWrapUpGeneration(running, runtime, signal, options);

			if (wrapUp.kind === "result") return wrapUp.result;

			running.timeoutWrapUpMode = true;
		}
	} finally {
		runtime.cleanupNoSessionSessionFile(running);
	}
}

type BackgroundWrapUpOutcome = { kind: "continue" } | { kind: "result"; result: SubagentResult };

/** Start the report-only wrap-up continuation for a background child. The
 * restart is bounded by the wrap-up deadline; any failure to start it becomes
 * the sub-agent's final failure result. */
async function continueBackgroundWrapUpGeneration(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
): Promise<BackgroundWrapUpOutcome> {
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
		});

		if (restart.kind === "cancelled") return { kind: "result", result: buildBackgroundCancellationResult(running) };

		if (restart.kind === "timedOut") {
			return { kind: "result", result: buildBackgroundRestartTimeoutResult(running, restart.expiry) };
		}

		return { kind: "continue" };
	} catch (error) {
		return {
			kind: "result",
			result: buildBackgroundWrapUpStartupFailure(running, error instanceof Error ? error.message : String(error)),
		};
	}
}

function watchBackgroundGeneration(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
	generationEntryCount: number,
): Promise<BackgroundGenerationOutcome> {
	const child = running.childProcess;

	if (!child) throw new Error("A background watch needs a launched child process.");
	running.terminalSummaryReaped = false;
	const processGroupPid = child.pid;
	const terminalGraceMs = 1000;
	const killEscalationMs = options.timeoutKillEscalationMs ?? TIMEOUT_KILL_ESCALATION_MS;
	const groupInspector = createProcessGroupInspector(options);

	const observeSession = (now: number): boolean => {
		const sessionReadable =
			observeSessionGrowth(running, now) && (!running.noSession || running.timeoutWarnThreshold !== undefined);

		observeProgressSidecar(running, now);
		observeAnswerWait(running, now);

		return sessionReadable;
	};

	return new Promise((resolve) => {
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
			child.removeListener("exit", onExit);
			child.removeListener("error", onError);
		};

		const finish = (outcome: BackgroundGenerationOutcome) => {
			if (settled) return;
			settled = true;
			cleanup();
			// The generation is over; a replacement starts only after this outcome.
			discardDeclaredWait(running);
			resolve(outcome);
		};

		// SIGKILL goes to any group not already proven stopped. It never waits
		// for a process-table scan, which may fail slowly.
		const killUnlessStopped = (kill: () => void) => {
			if (!settled && processGroupPid && !groupInspector.knownStopped(processGroupPid)) kill();
		};

		// The cleanup verdict is due a fixed time after termination begins,
		// whether or not the leader ever exits or a scan ever answers.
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

		// A spent hard budget must terminate the child even when it has no
		// session file to poll, so this runs outside the session-stat block.
		const enforceTimeoutBudget = (now: number): boolean => {
			const expired = checkSubagentTimeout(running, now);

			if (!expired) return false;

			// The only honest moment to ask whether the child beat the deadline is
			// before the signal goes out. Its Pi process writes an ordinary `done`
			// on the way out of our own SIGTERM, so anything published after this
			// point is a consequence of the kill, not a verdict that outranks it.
			if (hasSubagentExitSidecar(running.sessionFile)) return false;
			running.timeoutExpiry = expired;

			if (!running.timeoutKillTimer) beginKill();

			return true;
		};

		const enforceTimeoutWrapUp = (now: number): boolean => {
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

		// A summary that stays identical across the terminal grace window means
		// the child finished writing its report but never exited; reap it.
		const reapTerminalSummary = createTerminalSummaryReaper(running, runtime, terminalGraceMs, generationEntryCount);

		let deadGroupSeenAt: number | undefined;

		// A spawned child reports its exit as its group ends; a hosted child's report from hc follows shortly after.
		const awaitingHostedExitReport = (now: number): boolean => {
			if (!running.hostedTerminal || child.exitCode !== null || child.signalCode !== null) return false;
			deadGroupSeenAt ??= now;

			return now - deadGroupSeenAt < (options.hostedExitReportGraceMs ?? HOSTED_EXIT_REPORT_GRACE_MS);
		};

		const pollSawDeadGroup = (): boolean => {
			if (processGroupPid && !groupInspector.groupExists(processGroupPid)) {
				// The exit handler already consumed the sidecar; let its group waiter
				// finalize the captured result instead of consuming it a second time.
				if (exited) return true;

				if (awaitingHostedExitReport(Date.now())) return true;
				finalizeExit(child.exitCode, consumeSubagentExitSignal(running.sessionFile));

				return true;
			}

			return false;
		};

		const deadlineHold = (): boolean =>
			Boolean(running.timeoutExpiry || (running.timeoutWrapUp && !running.timeoutWrapUpMode));

		const pollOnce = (): void => {
			const now = Date.now();
			const sessionReadable = observeSession(now);
			checkTimeoutDeadlines(now);
			armDeadlineTimer();

			if (pollSawDeadGroup()) return;

			if (deadlineHold()) return;

			if (!sessionReadable) return;

			reapTerminalSummary();
		};

		const pollInterval = setInterval(pollOnce, 1000);

		const finalizeExit = (code: number | null, exitSignal: ReturnType<typeof consumeSubagentExitSignal>) => {
			if (shouldRestartForWrapUp(running, signal.aborted, exitSignal?.reason)) {
				finish({ kind: "restart" });

				return;
			}

			// A stop by the parent or the user is cancelled, also during a time-limit kill (ADR 0006 precedence, row 1).
			if (signal.aborted) {
				finish({ kind: "result", result: buildBackgroundAbortResult(running, code, exitSignal) });

				return;
			}

			finish({ kind: "result", result: buildBackgroundExitResult(running, code, exitSignal) });
		};

		// The runtime killed this generation (budget, wrap-up, or abort); its
		// result is only honest once every process in the group is gone.
		const runtimeOwnsExit = (): boolean =>
			Boolean(running.timeoutExpiry) || Boolean(running.timeoutWrapUp && !running.timeoutWrapUpMode) || signal.aborted;

		// The kill escalation has run and had time to take effect, yet the group
		// may still hold live processes. Report that instead of waiting forever,
		// and never start a replacement beside processes that may still run.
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

		// The leader's reported exit, or its state read now when it never reported one.
		const exitedOrCurrentState = () =>
			exited ?? { code: child.exitCode, exitSignal: consumeSubagentExitSignal(running.sessionFile) };

		const onCleanupDeadline = () => {
			cleanupDeadlineTimer = undefined;

			if (settled) return;

			// Proven stopped just now: the exit event (or the next poll) finalizes it.
			if (processGroupPid && groupInspector.knownStopped(processGroupPid)) {
				if (exited) finalizeExit(exited.code, exited.exitSignal);

				return;
			}

			const captured = exitedOrCurrentState();
			finalizeUnconfirmedGroup(captured.code, captured.exitSignal);
		};

		// Polls only to notice the group stopping after the leader exited. The
		// verdict for a group that never stops comes from the cleanup deadline.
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
			// A refused signal says nothing about the child: it may still be running. The
			// group probe, the SIGKILL escalation and the cleanup deadline decide, so no
			// replacement starts and no verdict is given while the group may be live. Only
			// a group already gone has a verdict to give. The error is emitted on every
			// refused signal, so this listener stays until the watch settles.
			if (isRefusedSignalError(error)) {
				pollSawDeadGroup();

				return;
			}

			// Any other error means the child never ran, so no replacement is started for it.
			finish({ kind: "result", result: buildBackgroundSpawnFailureResult(running, error) });
		};

		signal.addEventListener("abort", onAbort, { once: true });
		child.once("exit", onExit);
		child.on("error", onError);
		armDeadlineTimer();
	});
}
