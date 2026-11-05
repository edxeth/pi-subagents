import { existsSync } from "node:fs";
import { findLastSubagentOutputWithSource, getNewEntries, type SubagentOutput } from "../session/session.ts";
import type { RunningSubagent, SubagentResult, SubagentSummarySource } from "../types.ts";
import { resolveFinalContextUsage } from "./final-context-usage.ts";
import type { ExpiredTimeoutBudget } from "./timeout-budget.ts";
import { withTimeoutWrapUp, writeTimeoutVerdict } from "./timeout-result.ts";

type BackgroundExitSignal = ReturnType<typeof import("../mux.ts").consumeSubagentExitSignal>;

/** A ping is child-initiated and asks the parent for help, so it still
 * outranks the kill. A `done` at this point does not: see above. */
function resolveBackgroundTimeoutExpiry(
	running: RunningSubagent,
	exitSignal: BackgroundExitSignal | undefined,
): ExpiredTimeoutBudget | undefined {
	return running.timeoutExpiry && exitSignal?.reason !== "ping" ? running.timeoutExpiry : undefined;
}

/** A child shut down by the runtime often exits cleanly. Reporting that
 * as exit 0 would file a killed runaway as a success. */
function resolveBackgroundExitCode(
	code: number | null,
	exitSignal: BackgroundExitSignal | undefined,
	timedOut: ExpiredTimeoutBudget | undefined,
): number {
	return timedOut ? code || 1 : (exitSignal?.exitCode ?? code ?? 1);
}

/** Summary precedence inside a session-bearing background exit: the
 * transcript first, then stream tails, then the bare runtime line. A non-zero
 * exit without stderr falls through to the default runtime line. */
function resolveSessionedBackgroundSummary(
	running: RunningSubagent,
	exitCode: number,
	stdout: string | undefined,
	stderr: string | undefined,
): SubagentOutput {
	const output = findLastSubagentOutputWithSource(getNewEntries(running.sessionFile, running.launchEntryCount ?? 0));

	if (output) return output;

	if (exitCode !== 0 && stderr) {
		return { summary: `Background agent exited with code ${exitCode}\n\n${stderr}`, summarySource: "runtime" };
	}

	if (exitCode === 0 && stdout) return { summary: stdout, summarySource: "subagent" };

	if (exitCode === 0) return { summary: "Background agent exited without output", summarySource: "runtime" };

	return { summary: `Background agent exited with code ${exitCode}`, summarySource: "runtime" };
}

/** Summary precedence for a background exit: the session transcript first,
 * then stream tails, then the bare runtime line. */
function resolveBackgroundExitSummary(
	running: RunningSubagent,
	exitCode: number,
	stdout: string | undefined,
	stderr: string | undefined,
): SubagentOutput {
	if ((!running.noSession || running.timeoutWarnThreshold !== undefined) && existsSync(running.sessionFile)) {
		return resolveSessionedBackgroundSummary(running, exitCode, stdout, stderr);
	}

	if (stdout) return { summary: stdout, summarySource: "subagent" };

	if (exitCode !== 0 && stderr) {
		return { summary: `Background agent exited with code ${exitCode}\n\n${stderr}`, summarySource: "runtime" };
	}

	return { summary: `Background agent exited with code ${exitCode}`, summarySource: "runtime" };
}

/** Stream tails the parent still holds for a finished child. */
function backgroundStreamTails(running: RunningSubagent) {
	return { stdout: running.stdoutTail?.trim(), stderr: running.stderrTail?.trim() };
}

/** Stamp the verdict fields a spent budget contributes to an exit result. */
function applyBackgroundTimeoutResultFields(
	running: RunningSubagent,
	result: SubagentResult,
	timedOut: ExpiredTimeoutBudget | undefined,
): void {
	if (timedOut && !running.noSession) writeTimeoutVerdict(running, timedOut.kind);

	if (!timedOut) return;

	result.timedOut = timedOut.kind;
	result.timedOutAfter = timedOut.seconds;

	if (running.timeoutBlocksResume === true) result.timeoutBlocksResume = true;
}

/** Assemble the parent-visible result of a finalized background exit. */
export function buildBackgroundExitResult(
	running: RunningSubagent,
	code: number | null,
	exitSignal: BackgroundExitSignal,
): SubagentResult {
	const elapsed = Math.floor((Date.now() - running.startTime) / 1000);
	const timedOut = resolveBackgroundTimeoutExpiry(running, exitSignal);
	const exitCode = resolveBackgroundExitCode(code, exitSignal, timedOut);
	const errorMessage = exitSignal?.reason === "error" ? exitSignal.errorMessage : undefined;
	const finalContextUsage = resolveFinalContextUsage(running, exitSignal);
	const { stdout, stderr } = backgroundStreamTails(running);
	const { summary, summarySource } = resolveBackgroundExitSummary(running, exitCode, stdout, stderr);

	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary: running.terminalSummaryReaped
			? `The caller's watcher sent SIGTERM after the child's final report stayed unchanged.\n\n${summary}`
			: summary,
		summarySource: running.terminalSummaryReaped ? "watcher-reaped" : summarySource,
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode,
		elapsed,
		outputTokens: exitSignal?.outputTokens,
		...finalContextUsage,
		ping: exitSignal?.ping,
		errorMessage,
	};

	applyBackgroundTimeoutResultFields(running, result, timedOut);

	if (running.timeoutKillFailed === true) result.timeoutKillFailed = true;

	return withTimeoutWrapUp(running, result);
}

export function buildBackgroundRestartTimeoutResult(
	running: RunningSubagent,
	expiry: ExpiredTimeoutBudget,
): SubagentResult {
	let summary = "The report-only continuation could not start before the original hard deadline.";
	let summarySource: SubagentSummarySource = "runtime";

	if (existsSync(running.sessionFile)) {
		const output = findLastSubagentOutputWithSource(getNewEntries(running.sessionFile, running.launchEntryCount ?? 0));

		if (output) ({ summary, summarySource } = output);
	}

	if (!running.noSession) {
		writeTimeoutVerdict(running, expiry.kind);
	}

	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary,
		summarySource,
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		timedOut: expiry.kind,
		timedOutAfter: expiry.seconds,
	};

	if (running.timeoutBlocksResume === true) result.timeoutBlocksResume = true;

	if (running.timeoutKillFailed === true) result.timeoutKillFailed = true;

	return withTimeoutWrapUp(running, result);
}

/** Failure result for a child whose process errored without an exit. */
export function buildBackgroundSpawnFailureResult(running: RunningSubagent, error: Error): SubagentResult {
	return withTimeoutWrapUp(running, {
		name: running.name,
		task: running.task,
		summary: `Background agent failed to start: ${error.message}`,
		summarySource: "runtime",
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		error: error.message,
	});
}

/** Result for a generation ended by the parent's abort instead of an exit. */
export function buildBackgroundCancellationResult(running: RunningSubagent): SubagentResult {
	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary: "Subagent cancelled.",
		summarySource: "runtime",
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		error: "cancelled",
	};

	if (running.timeoutKillFailed === true) result.timeoutKillFailed = true;

	return withTimeoutWrapUp(running, result);
}

/**
 * Result for a generation the parent or the user stopped (ADR 0006, "Terminal
 * outcome precedence", row 1): cancelled, whatever the child recorded on its
 * way out. Its shutdown writes an ordinary `done`, and a "needs input" it
 * recorded before the stop does not change the verdict either, so the result
 * carries no ping. The captured exit metadata (tokens, context usage) is kept.
 */
export function buildBackgroundAbortResult(
	running: RunningSubagent,
	code: number | null,
	exitSignal: BackgroundExitSignal,
): SubagentResult {
	const exited = buildBackgroundExitResult(running, code, exitSignal);

	return {
		...exited,
		exitCode: exited.exitCode || 1,
		summary: "Subagent cancelled.",
		summarySource: "runtime",
		error: "cancelled",
		ping: undefined,
		// The stop wins over a time limit that expired first (ADR 0006 precedence, row 1): the parent reads a cancel.
		timedOut: undefined,
		timedOutAfter: undefined,
	};
}

/**
 * Result for an aborted generation whose process group could not be confirmed
 * stopped. The child may have exited 0 on our SIGTERM, but with processes that
 * may still run that is a failed cancellation, never a completion.
 */
export function buildBackgroundUnconfirmedAbortResult(
	running: RunningSubagent,
	code: number | null,
	exitSignal: BackgroundExitSignal,
): SubagentResult {
	return {
		...buildBackgroundAbortResult(running, code, exitSignal),
		summary: "Subagent cancelled, but its process group could not be confirmed stopped.",
		timeoutKillFailed: true,
	};
}

/** Result for a wrap-up continuation that could not be started at all. */
export function buildBackgroundWrapUpStartupFailure(running: RunningSubagent, message: string): SubagentResult {
	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		summary: `The system interrupted this sub-agent for its time-limit wrap-up, but the wrap-up continuation failed to start: ${message}`,
		summarySource: "runtime",
		sessionFile: running.noSession ? undefined : running.sessionFile,
		exitCode: 1,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		error: message,
	};

	if (running.timeoutKillFailed === true) result.timeoutKillFailed = true;

	return withTimeoutWrapUp(running, result);
}
