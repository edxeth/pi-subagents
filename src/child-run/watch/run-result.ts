import { existsSync } from "node:fs";
import type { PollResult } from "../../mux/poll.ts";
import { resolveFinalContextUsage } from "../final-context-usage.ts";
import { findLastSubagentOutputWithSource, getNewEntries, type SubagentOutput } from "../../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import type { ExpiredTimeoutBudget } from "../timeout/timeout-budget.ts";
import { recordTimeoutVerdict } from "../timeout/timeout-sidecar.ts";

export interface RunExit {
	code: number | null;
	record: PollResult | null;
	childAsked: boolean;
	withoutReport(exitCode: number): SubagentOutput;
}

const MODE_FACTS = {
	background: {
		detached: "The parent session ended while this subagent kept running (parent-close-policy: continue).",
		stoppedWithoutReport: "The report-only continuation could not start before the original hard deadline.",
		unknownTokens: undefined,
		reportsUnconfirmedStop: true,
	},
	interactive: {
		detached: "The parent session ended while this subagent kept running in its pane (parent-close-policy: continue).",
		stoppedWithoutReport: "Sub-agent exited with code 1",
		unknownTokens: 0,
		reportsUnconfirmedStop: false,
	},
} as const;

type OutcomeFields = Omit<SubagentResult, "name" | "task" | "elapsed">;

function runResult(running: RunningSubagent, outcome: OutcomeFields) {
	const result: SubagentResult = {
		name: running.name,
		task: running.task,
		sessionFile: running.noSession ? undefined : running.sessionFile,
		elapsed: Math.floor((Date.now() - running.startTime) / 1000),
		...outcome,
	};

	if (running.timeoutWrapUp) result.timeoutWrapUp = running.timeoutWrapUp;

	if (running.backgroundHostFallback) result.backgroundHostFallback = running.backgroundHostFallback;

	return result;
}

export function keepsTranscript(running: RunningSubagent) {
	return !running.noSession || running.timeoutWarnThreshold !== undefined;
}

export function hasTranscript(running: RunningSubagent) {
	return keepsTranscript(running) && existsSync(running.sessionFile);
}

function lastReport(running: RunningSubagent) {
	return hasTranscript(running)
		? findLastSubagentOutputWithSource(getNewEntries(running.sessionFile, running.launchEntryCount ?? 0))
		: null;
}

function unconfirmedStop(running: RunningSubagent) {
	const fields: Pick<SubagentResult, "timeoutKillFailed"> =
		running.timeoutKillFailed && MODE_FACTS[running.mode].reportsUnconfirmedStop ? { timeoutKillFailed: true } : {};

	return fields;
}

function recordLimitStop(running: RunningSubagent, expiry: ExpiredTimeoutBudget) {
	if (!running.noSession) recordTimeoutVerdict(running, expiry.kind);

	const fields: Pick<SubagentResult, "timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed"> = {
		timedOut: expiry.kind,
		timedOutAfter: expiry.seconds,
	};

	if (running.timeoutBlocksResume) fields.timeoutBlocksResume = true;

	if (running.timeoutKillFailed) fields.timeoutKillFailed = true;

	return fields;
}

export function exitResult(running: RunningSubagent, exit: RunExit) {
	const { code, record } = exit;
	const expiry = exit.childAsked ? undefined : running.timeoutExpiry;
	const exitCode = expiry ? code || 1 : (record?.exitCode ?? code ?? 1);
	const output: SubagentOutput = lastReport(running) ?? exit.withoutReport(exitCode);
	const { summary, summarySource, stoppedBeforeResult } = output;

	return runResult(running, {
		summary: running.terminalSummaryReaped
			? `The caller's watcher sent SIGTERM after the child's final report stayed unchanged.\n\n${summary}`
			: summary,
		summarySource: running.terminalSummaryReaped ? "watcher-reaped" : summarySource,
		stoppedBeforeResult,
		exitCode,
		outputTokens: record?.outputTokens,
		...resolveFinalContextUsage(running, record),
		ping: expiry ? undefined : record?.ping,
		errorMessage: record?.reason === "error" ? record.errorMessage : undefined,
		...(expiry ? recordLimitStop(running, expiry) : unconfirmedStop(running)),
	});
}

export function cancelledExitResult(running: RunningSubagent, exit: RunExit, groupStopped: boolean) {
	const exited = exitResult(running, exit);

	const result: SubagentResult = {
		...exited,
		exitCode: exited.exitCode || 1,
		summary: groupStopped
			? "Subagent cancelled."
			: "Subagent cancelled, but its process group could not be confirmed stopped.",
		summarySource: "runtime",
		error: "cancelled",
		ping: undefined,
		timedOut: undefined,
		timedOutAfter: undefined,
	};

	return result;
}

export function limitStopResult(running: RunningSubagent, expiry: ExpiredTimeoutBudget) {
	const { stoppedWithoutReport, unknownTokens } = MODE_FACTS[running.mode];

	return runResult(running, {
		...(lastReport(running) ?? { summary: stoppedWithoutReport, summarySource: "runtime" }),
		exitCode: 1,
		outputTokens: unknownTokens,
		...recordLimitStop(running, expiry),
	});
}

export function cancelledResult(running: RunningSubagent) {
	return runResult(running, {
		summary: "Subagent cancelled.",
		summarySource: "runtime",
		exitCode: 1,
		outputTokens: MODE_FACTS[running.mode].unknownTokens,
		error: "cancelled",
		...unconfirmedStop(running),
	});
}

export function detachedResult(running: RunningSubagent) {
	return runResult(running, {
		summary: MODE_FACTS[running.mode].detached,
		summarySource: "runtime",
		exitCode: 0,
		outputTokens: 0,
	});
}

export function wrapUpStartupFailureResult(running: RunningSubagent, message: string) {
	return runResult(running, {
		summary: `The system interrupted this sub-agent for its time-limit wrap-up, but the wrap-up continuation failed to start: ${message}`,
		summarySource: "runtime",
		exitCode: 1,
		error: message,
		...unconfirmedStop(running),
	});
}

export function spawnFailureResult(running: RunningSubagent, message: string) {
	return runResult(running, {
		summary: `Background agent failed to start: ${message}`,
		summarySource: "runtime",
		exitCode: 1,
		error: message,
	});
}

export function watchErrorResult(running: RunningSubagent, message: string) {
	return runResult(running, {
		summary: `Subagent error: ${message}`,
		summarySource: "runtime",
		sessionFile: undefined,
		exitCode: 1,
		outputTokens: 0,
		error: message,
	});
}
