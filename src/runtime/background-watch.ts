import { existsSync, statSync } from "node:fs";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { getTerminalAssistantSummary, shouldReapStableTerminalSummary } from "../agents/titles.ts";
import { consumeSubagentExitSignal } from "../mux.ts";
import { hasSubagentExitSidecar } from "../session/exit-sidecar.ts";
import { getEntries, getEntryCount, getNewEntries, readSessionEntryLike } from "../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import {
	buildBackgroundCancellationResult,
	buildBackgroundExitResult,
	buildBackgroundRestartTimeoutResult,
	buildBackgroundSpawnFailureResult,
	buildBackgroundWrapUpStartupFailure,
} from "./background-exit-summary.ts";
import {
	TIMEOUT_KILL_ESCALATION_MS,
	checkSubagentTimeout,
	checkSubagentTimeoutWrapUp,
	getSubagentNextDeadlineAt,
	hasChildProgress,
	observeSubagentProgress,
} from "./timeout-budget.ts";
import { startTimeoutWrapUpWithinDeadline } from "./timeout-restart.ts";

export interface BackgroundWatchRuntime {
	cleanupNoSessionSessionFile(running: RunningSubagent): void;
	terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void;
	restartForTimeoutWrapUp?(running: RunningSubagent, signal: AbortSignal): Promise<void>;
}

type ProcessProbe = Pick<NodeJS.Process, "platform" | "kill">;

export interface BackgroundWatchOptions {
	/** Grace before a timeout kill escalates to SIGKILL. Injectable for tests. */
	timeoutKillEscalationMs?: number;
	processProbe?: ProcessProbe;
}

const MISSING_PROCESS_SCHEMA = Type.Object({ code: Type.Literal("ESRCH") });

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
 * True while any process in the child's group still exists.
 *
 * The group, not the leader: a leader can exit while the descendants it
 * spawned keep running, and those are the processes still burning the budget.
 */
function isChildProcessGroupAlive(running: RunningSubagent, processProbe: ProcessProbe): boolean {
	const pid = running.childProcess?.pid;

	return pid ? isProcessGroupAlive(pid, processProbe) : false;
}

function isProcessGroupAlive(pid: number, processProbe: ProcessProbe): boolean {
	try {
		processProbe.kill(processProbe.platform === "win32" ? pid : -pid, 0);

		return true;
	} catch (error) {
		return !Value.Check(MISSING_PROCESS_SCHEMA, error);
	}
}

async function terminateBackgroundGeneration(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	escalationMs: number,
	processProbe: ProcessProbe,
): Promise<void> {
	const pid = running.childProcess?.pid;
	runtime.terminateBackgroundChildProcess(running, "SIGTERM");

	if (!pid) return;
	const escalationAt = Date.now() + escalationMs;
	const giveUpAt = escalationAt + 1000;
	let escalated = false;

	while (isProcessGroupAlive(pid, processProbe) && Date.now() < giveUpAt) {
		if (!escalated && Date.now() >= escalationAt) {
			escalated = true;
			runtime.terminateBackgroundChildProcess(running, "SIGKILL");
		}

		// oxlint-disable-next-line eslint/no-await-in-loop -- Polling: each probe depends on the previous delay elapsing.
		await new Promise((resolve) => setTimeout(resolve, 25));
	}

	if (isProcessGroupAlive(pid, processProbe)) running.timeoutKillFailed = true;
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
 * never exited. Returns the poll callback; holds the stability state. */
function createTerminalSummaryReaper(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	terminalGraceMs: number,
): () => void {
	let terminalSummary: string | null = null;
	let terminalSeenAt = 0;

	return () => {
		try {
			if (!shouldReapStableTerminalSummary(running)) return;

			const summary = getTerminalAssistantSummary(
				getEntries(running.sessionFile)
					.slice(running.launchEntryCount ?? 0)
					.map(readSessionEntryLike),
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
			runtime.terminateBackgroundChildProcess(running, "SIGTERM");
		} catch {}
	};
}

/**
 * Watch a background subagent until it exits. Listens for the child process
 * exit event, polls the session file for widget updates, and handles abort.
 */
export function watchBackgroundSubagentWithRuntime(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions = {},
): Promise<SubagentResult> {
	return watchBackgroundSubagentUntilFinal(running, runtime, signal, options);
}

async function watchBackgroundSubagentUntilFinal(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions,
): Promise<SubagentResult> {
	try {
		while (true) {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Each generation must finish before the next restart decision.
			const outcome = await watchBackgroundGeneration(running, runtime, signal, options);

			if (outcome.kind === "result") return outcome.result;

			if (signal.aborted) return buildBackgroundCancellationResult(running);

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
					options.processProbe ?? process,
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
): Promise<BackgroundGenerationOutcome> {
	const child = running.childProcess;

	if (!child) throw new Error("A background watch needs a launched child process.");
	const processGroupPid = child.pid;
	const terminalGraceMs = 1000;
	const killEscalationMs = options.timeoutKillEscalationMs ?? TIMEOUT_KILL_ESCALATION_MS;
	const processProbe = options.processProbe ?? process;

	const observeSession = (now: number): boolean => {
		try {
			if (!existsSync(running.sessionFile)) return false;
			const stat = statSync(running.sessionFile);
			const previousEntries = running.entries ?? 0;
			const entries = getEntryCount(running.sessionFile);

			const produced =
				entries > previousEntries ? hasChildProgress(getNewEntries(running.sessionFile, previousEntries)) : false;

			observeSubagentProgress(running, stat.size, now, produced);
			running.entries = entries;

			return !running.noSession || running.timeoutWarnThreshold !== undefined;
		} catch {
			return false;
		}
	};

	const onAbort = () => {
		terminateChildProcessGroup(running, "SIGTERM");
		setTimeout(() => {
			if (processGroupPid && isProcessGroupAlive(processGroupPid, processProbe)) {
				terminateChildProcessGroup(running, "SIGKILL");
			}
		}, 5000);
	};

	return new Promise((resolve) => {
		let settled = false;
		let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
		let groupExitPoll: ReturnType<typeof setInterval> | undefined;

		const cleanup = () => {
			clearInterval(pollInterval);

			if (deadlineTimer) clearTimeout(deadlineTimer);

			if (groupExitPoll) clearInterval(groupExitPoll);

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
			resolve(outcome);
		};

		const beginKill = () => {
			if (!running.timeoutKillTimer) {
				running.timeoutKillTimer = setTimeout(() => {
					running.timeoutKillTimer = undefined;

					if (settled || !processGroupPid || !isProcessGroupAlive(processGroupPid, processProbe)) return;
					runtime.terminateBackgroundChildProcess(running, "SIGKILL");
				}, killEscalationMs);
				running.timeoutKillTimer.unref?.();
			}

			runtime.terminateBackgroundChildProcess(running, "SIGTERM");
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
		const reapTerminalSummary = createTerminalSummaryReaper(running, runtime, terminalGraceMs);

		const pollSawDeadGroup = (): boolean => {
			if (processGroupPid && !isChildProcessGroupAlive(running, processProbe)) {
				// The exit handler already consumed the sidecar; let its group waiter
				// finalize the captured result instead of consuming it a second time.
				if (groupExitPoll) return true;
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

			finish({ kind: "result", result: buildBackgroundExitResult(running, code, exitSignal) });
		};

		// The runtime killed this generation (budget, wrap-up, or abort); its
		// result is only honest once every process in the group is gone.
		const runtimeOwnsExit = (): boolean =>
			Boolean(running.timeoutExpiry) || Boolean(running.timeoutWrapUp && !running.timeoutWrapUpMode) || signal.aborted;

		const armGroupExitWaiter = (
			groupPid: number,
			code: number | null,
			exitSignal: ReturnType<typeof consumeSubagentExitSignal>,
		) => {
			if (groupExitPoll) return;

			groupExitPoll = setInterval(() => {
				if (isProcessGroupAlive(groupPid, processProbe)) return;
				clearInterval(groupExitPoll);
				groupExitPoll = undefined;
				finalizeExit(code, exitSignal);
			}, 25);
			groupExitPoll.unref?.();
		};

		const onExit = (code: number | null) => {
			const exitSignal = consumeSubagentExitSignal(running.sessionFile);

			if (runtimeOwnsExit() && processGroupPid && isProcessGroupAlive(processGroupPid, processProbe)) {
				armGroupExitWaiter(processGroupPid, code, exitSignal);

				return;
			}

			finalizeExit(code, exitSignal);
		};

		const onError = (error: Error) => {
			if (shouldRestartForWrapUp(running, signal.aborted)) {
				finish({ kind: "restart" });

				return;
			}

			finish({ kind: "result", result: buildBackgroundSpawnFailureResult(running, error) });
		};

		signal.addEventListener("abort", onAbort, { once: true });
		child.once("exit", onExit);
		child.once("error", onError);
		armDeadlineTimer();
	});
}
