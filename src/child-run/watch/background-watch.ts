import { consumeSubagentExitSignal } from "../../session/exit-sidecar.ts";
import {
	createProcessGroupInspector,
	type ProcessGroupInspectorOptions,
} from "../../process/process-group-liveness.ts";
import { createGroupStop, isRefusedSignalError, STOP_ESCALATION_MS } from "../../process/process-group-stop.ts";
import { getEntries, readSessionEntryLike, type SubagentOutput } from "../../session/session.ts";
import type { RunningSubagent } from "../../types.ts";
import { hasRunOpenMarker } from "../run-open-marker.ts";
import { createDeadlineClock } from "./deadline-clock.ts";
import {
	cancelledExitResult,
	childAsked,
	decideReportPhase,
	exitResult,
	hasTranscript,
	type RunExit,
	spawnFailureResult,
} from "./run-result.ts";
import { type RunEnd, watchRun } from "./run-watch.ts";
import { getTerminalAssistantSummary, shouldReapStableTerminalSummary } from "./terminal-summary.ts";

export interface BackgroundWatchRuntime {
	terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void;
}

export interface BackgroundWatchOptions extends ProcessGroupInspectorOptions {
	timeoutKillEscalationMs?: number;
	onPoll?: () => void;
}

const POLL_MS = 1000;

const STABLE_REPORT_MS = 1000;

// WARNING: herdr-core reports a hosted child's exit a moment after its process group ended (src/mux/herdr-core-process.ts), and the exit code and output tail come only with that report: settling at the dead group loses both.
const HOSTED_EXIT_REPORT_GRACE_MS = 5000;

function readTerminalSummary(running: RunningSubagent) {
	try {
		const entries = getEntries(running.sessionFile)
			.slice(running.launchEntryCount ?? 0)
			.map(readSessionEntryLike);

		return getTerminalAssistantSummary(entries) || null;
	} catch {
		// WARNING: the child creates and appends to this file while it runs: a missing file or a half-written line is no report yet, and a throw in the poll crashes the parent.
		return undefined;
	}
}

function createStableReportCheck(running: RunningSubagent) {
	let report: string | null = null;
	let seenAt = 0;

	return () => {
		if (!shouldReapStableTerminalSummary(running) || running.noSession) return false;

		const current = hasRunOpenMarker(running.sessionFile) ? null : readTerminalSummary(running);

		if (current === undefined) return false;

		if (current === null || current !== report) {
			report = current;
			seenAt = Date.now();

			return false;
		}

		return Date.now() - seenAt >= STABLE_REPORT_MS;
	};
}

function streamOutput(running: RunningSubagent, exitCode: number) {
	const stdout = running.stdoutTail?.trim();
	const stderr = running.stderrTail?.trim();
	const reportsToTranscript = hasTranscript(running);

	if (stdout && (exitCode === 0 || !reportsToTranscript)) {
		return { summary: stdout, summarySource: "subagent" } satisfies SubagentOutput;
	}

	const summary =
		exitCode === 0 && reportsToTranscript
			? "Background agent exited without output"
			: `Background agent exited with code ${exitCode}${exitCode !== 0 && stderr ? `\n\n${stderr}` : ""}`;

	return { summary, summarySource: "runtime" } satisfies SubagentOutput;
}

function watchProcess(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	options: BackgroundWatchOptions,
	cancelled: AbortSignal,
	detached: AbortSignal,
) {
	const child = running.childProcess;

	if (!child) throw new Error("A background watch needs a launched child process.");
	const groupPid = child.pid;
	const inspector = createProcessGroupInspector(options);
	const reportIsStable = createStableReportCheck(running);
	running.terminalSummaryReaped = false;

	return new Promise<RunEnd>((resolve) => {
		let settled = false;
		let exited: RunExit | undefined;
		let deadGroupSeenAt: number | undefined;

		const finish = (end: RunEnd) => {
			settled = true;
			clearInterval(poll);
			clock.dispose();
			stop.dispose();
			cancelled.removeEventListener("abort", onCancel);
			detached.removeEventListener("abort", onDetach);
			child.removeListener("exit", onExit);
			child.removeListener("error", onError);
			resolve(end);
		};

		const takeExit = (code: number | null) => {
			const record = consumeSubagentExitSignal(running.sessionFile);

			decideReportPhase(running, record);

			return {
				code,
				record,
				childAsked: childAsked(running, record),
				withoutReport: (exitCode: number) => streamOutput(running, exitCode),
			} satisfies RunExit;
		};

		const settle = (exit: RunExit, groupStopped: boolean) => {
			if (settled) return;

			if (!groupStopped) running.timeoutKillFailed = true;

			finish({
				kind: "result",
				result: cancelled.aborted ? cancelledExitResult(running, exit, groupStopped) : exitResult(running, exit),
			});
		};

		const groupKnownStopped = () => !groupPid || inspector.knownStopped(groupPid);

		const stop = createGroupStop({
			pid: groupPid,
			inspector,
			send: (signal) => runtime.terminateBackgroundChildProcess(running, signal),
			escalationMs: options.timeoutKillEscalationMs ?? STOP_ESCALATION_MS,
			onDeadline() {
				if (!groupKnownStopped()) settle(exited ?? takeExit(child.exitCode), false);
				else if (exited) settle(exited, true);
			},
		});

		const onCancel = () => stop.terminate();

		// WARNING: the referenced poll keeps a `pi -p` parent alive; at its exit a `continue` child is let go. That child still acts on its own limits and records its verdict (ADR 0012), but nothing stops it when it is frozen.
		const onDetach = () => finish({ kind: "detached" });

		const stopForLimit = () => {
			if (!stop.started()) stop.terminate();
		};

		const clock = createDeadlineClock(running, stopForLimit);

		const awaitsHostedExitReport = () => {
			if (!running.hostedTerminal || child.exitCode !== null || child.signalCode !== null) return false;
			deadGroupSeenAt ??= Date.now();

			return Date.now() - deadGroupSeenAt < HOSTED_EXIT_REPORT_GRACE_MS;
		};

		const settleIfGroupIsGone = () => {
			if (settled || !groupPid || inspector.groupExists(groupPid)) return false;

			if (!exited && !awaitsHostedExitReport()) settle(takeExit(child.exitCode), true);

			return true;
		};

		const poll = setInterval(() => {
			clock.tick();

			if (!settled && !settleIfGroupIsGone() && !running.timeoutExpiry && reportIsStable()) {
				// WARNING: record before signalling: the exit callback may run synchronously.
				running.terminalSummaryReaped = true;
				runtime.terminateBackgroundChildProcess(running, "SIGTERM");
			}

			options.onPoll?.();
		}, POLL_MS);

		const onExit = (code: number | null) => {
			const exit = takeExit(code);

			if ((!running.timeoutExpiry && !cancelled.aborted) || groupKnownStopped()) {
				settle(exit, true);

				return;
			}

			exited = exit;
			stop.armDeadline();
			void stop.ended().then(() => settle(exit, true));
		};

		const onError = (error: Error) => {
			if (isRefusedSignalError(error)) settleIfGroupIsGone();
			else finish({ kind: "result", result: spawnFailureResult(running, error.message) });
		};

		cancelled.addEventListener("abort", onCancel, { once: true });
		detached.addEventListener("abort", onDetach, { once: true });
		child.once("exit", onExit);
		child.on("error", onError);
	});
}

export function watchBackgroundSubagentWithRuntime(
	running: RunningSubagent,
	runtime: BackgroundWatchRuntime,
	signal: AbortSignal,
	options: BackgroundWatchOptions = {},
) {
	return watchRun(running, (detached) => watchProcess(running, runtime, options, signal, detached));
}
