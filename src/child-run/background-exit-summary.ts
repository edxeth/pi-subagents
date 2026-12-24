import { existsSync } from "node:fs";
import { findLastSubagentOutputWithSource, getNewEntries, type SubagentOutput } from "../session/session.ts";
import type { RunningSubagent, SubagentResult, SubagentSummarySource } from "../types.ts";
import { resolveFinalContextUsage } from "../observe/final-context-usage.ts";
import type { ExpiredTimeoutBudget } from "./timeout/timeout-budget.ts";
import { withTimeoutWrapUp, writeTimeoutVerdict } from "./timeout/timeout-result.ts";

type BackgroundExitSignal = ReturnType<typeof import("../mux.ts").consumeSubagentExitSignal>;

function resolveBackgroundTimeoutExpiry(running: RunningSubagent, exitSignal: BackgroundExitSignal | undefined) {
	return running.timeoutExpiry && exitSignal?.reason !== "ping" ? running.timeoutExpiry : undefined;
}

function resolveBackgroundExitCode(
	code: number | null,
	exitSignal: BackgroundExitSignal | undefined,
	timedOut: ExpiredTimeoutBudget | undefined,
) {
	return timedOut ? code || 1 : (exitSignal?.exitCode ?? code ?? 1);
}

function resolveSessionedBackgroundSummary(
	running: RunningSubagent,
	exitCode: number,
	stdout: string | undefined,
	stderr: string | undefined,
) {
	const output = findLastSubagentOutputWithSource(getNewEntries(running.sessionFile, running.launchEntryCount ?? 0));

	if (output) return output;

	if (exitCode !== 0 && stderr) {
		return {
			summary: `Background agent exited with code ${exitCode}\n\n${stderr}`,
			summarySource: "runtime",
		} satisfies SubagentOutput;
	}

	if (exitCode === 0 && stdout) return { summary: stdout, summarySource: "subagent" } satisfies SubagentOutput;

	if (exitCode === 0)
		return { summary: "Background agent exited without output", summarySource: "runtime" } satisfies SubagentOutput;

	return {
		summary: `Background agent exited with code ${exitCode}`,
		summarySource: "runtime",
	} satisfies SubagentOutput;
}

function resolveBackgroundExitSummary(
	running: RunningSubagent,
	exitCode: number,
	stdout: string | undefined,
	stderr: string | undefined,
) {
	if ((!running.noSession || running.timeoutWarnThreshold !== undefined) && existsSync(running.sessionFile)) {
		return resolveSessionedBackgroundSummary(running, exitCode, stdout, stderr);
	}

	if (stdout) return { summary: stdout, summarySource: "subagent" } satisfies SubagentOutput;

	if (exitCode !== 0 && stderr) {
		return {
			summary: `Background agent exited with code ${exitCode}\n\n${stderr}`,
			summarySource: "runtime",
		} satisfies SubagentOutput;
	}

	return {
		summary: `Background agent exited with code ${exitCode}`,
		summarySource: "runtime",
	} satisfies SubagentOutput;
}

function backgroundStreamTails(running: RunningSubagent) {
	return { stdout: running.stdoutTail?.trim(), stderr: running.stderrTail?.trim() };
}

function applyBackgroundTimeoutResultFields(
	running: RunningSubagent,
	result: SubagentResult,
	timedOut: ExpiredTimeoutBudget | undefined,
) {
	if (timedOut && !running.noSession) writeTimeoutVerdict(running, timedOut.kind);

	if (!timedOut) return;

	result.timedOut = timedOut.kind;
	result.timedOutAfter = timedOut.seconds;

	if (running.timeoutBlocksResume === true) result.timeoutBlocksResume = true;
}

export function buildBackgroundExitResult(
	running: RunningSubagent,
	code: number | null,
	exitSignal: BackgroundExitSignal,
) {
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

export function buildBackgroundRestartTimeoutResult(running: RunningSubagent, expiry: ExpiredTimeoutBudget) {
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

export function buildBackgroundSpawnFailureResult(running: RunningSubagent, error: Error) {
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

export function buildBackgroundCancellationResult(running: RunningSubagent) {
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

export function buildBackgroundAbortResult(
	running: RunningSubagent,
	code: number | null,
	exitSignal: BackgroundExitSignal,
) {
	const exited = buildBackgroundExitResult(running, code, exitSignal);

	return {
		...exited,
		exitCode: exited.exitCode || 1,
		summary: "Subagent cancelled.",
		summarySource: "runtime",
		error: "cancelled",
		ping: undefined,
		timedOut: undefined,
		timedOutAfter: undefined,
	} satisfies SubagentResult;
}

export function buildBackgroundUnconfirmedAbortResult(
	running: RunningSubagent,
	code: number | null,
	exitSignal: BackgroundExitSignal,
) {
	return {
		...buildBackgroundAbortResult(running, code, exitSignal),
		summary: "Subagent cancelled, but its process group could not be confirmed stopped.",
		timeoutKillFailed: true,
	} satisfies SubagentResult;
}

export function buildBackgroundWrapUpStartupFailure(running: RunningSubagent, message: string) {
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
