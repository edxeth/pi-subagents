import { existsSync } from "node:fs";
import { reportPhaseStartsAt } from "../../launch-contract/limit-instants.ts";
import type { PollResult } from "../../mux/poll.ts";
import { resolveFinalContextUsage } from "../final-context-usage.ts";
import { findLastSubagentOutputWithSource, getNewEntries, type SubagentOutput } from "../../session/session.ts";
import type { RunningSubagent, SubagentResult } from "../../types.ts";
import type { ExpiredTimeoutBudget } from "../timeout/timeout-budget.ts";
import { readSubagentTimeoutSidecar, recordTimeoutVerdict } from "../timeout/timeout-sidecar.ts";

export interface RunExit {
	code: number | null;
	record: PollResult | null;
	childAsked: boolean;
	withoutReport(exitCode: number): SubagentOutput;
}

const MODE_FACTS = {
	background: {
		detached: "The parent session ended while this subagent kept running (parent-close-policy: continue).",
		unknownTokens: undefined,
		reportsUnconfirmedStop: true,
	},
	interactive: {
		detached: "The parent session ended while this subagent kept running in its pane (parent-close-policy: continue).",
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

	if (running.backgroundHostFallback) result.backgroundHostFallback = running.backgroundHostFallback;

	return result;
}

export function hasTranscript(running: RunningSubagent) {
	return !running.noSession && existsSync(running.sessionFile);
}

// WARNING: decide at the end, by the child's own clock: a parent that was busy or asleep looked too late, and its look alone would miss a report phase. A crash leaves no exit record, but the child wrote its verdict when the phase began (ADR 0012).
export function decideReportPhase(running: RunningSubagent, record: PollResult | null) {
	const timeoutSeconds = running.timeoutBudget?.timeoutSeconds;

	if (timeoutSeconds === undefined) return;

	if (readSubagentTimeoutSidecar(running.sessionFile)?.kind === "timeout") running.reportPhaseOpen = true;
	else if (record?.endedAt !== undefined)
		running.reportPhaseOpen = record.endedAt >= reportPhaseStartsAt(running.startTime, timeoutSeconds);
}

// WARNING: a question the child records in its report phase was left open when its time ran out; that run ends with its report, not as needs input (ADR 0006).
export function childAsked(running: RunningSubagent, record: PollResult | null) {
	return record?.reason === "ping" && !running.reportPhaseOpen;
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

	const fields: Pick<
		SubagentResult,
		"timedOut" | "timedOutAfter" | "timedOutDuring" | "timeoutBlocksResume" | "timeoutKillFailed"
	> = {
		timedOut: expiry.kind,
		timedOutAfter: expiry.seconds,
	};

	if (expiry.runningWork) fields.timedOutDuring = expiry.runningWork;

	if (running.timeoutBlocksResume) fields.timeoutBlocksResume = true;

	if (running.timeoutKillFailed) fields.timeoutKillFailed = true;

	return fields;
}

function recordReportPhaseEnd(running: RunningSubagent) {
	const seconds = running.timeoutBudget?.timeoutSeconds;

	if (!running.reportPhaseOpen || seconds === undefined) return {};

	if (!running.noSession) recordTimeoutVerdict(running, "timeout");

	const fields: Pick<SubagentResult, "endedInReportPhase" | "timeoutBlocksResume"> = {
		endedInReportPhase: { seconds },
	};

	if (running.timeoutBlocksResume) fields.timeoutBlocksResume = true;

	return fields;
}

function limitFields(running: RunningSubagent, expiry: ExpiredTimeoutBudget | undefined, asked: boolean) {
	if (expiry) return recordLimitStop(running, expiry);

	if (asked) return unconfirmedStop(running);

	return { ...unconfirmedStop(running), ...recordReportPhaseEnd(running) };
}

function withOpenQuestion(summary: string, question: string) {
	if (summary.includes(question)) return summary;
	const asked = `It ended with a question to you:\n\n${question}`;

	return question.includes(summary.trim()) ? asked : `${summary}\n\n${asked}`;
}

export function exitResult(running: RunningSubagent, exit: RunExit) {
	const { code, record } = exit;
	const expiry = exit.childAsked ? undefined : running.timeoutExpiry;
	const openQuestion = exit.childAsked || expiry ? undefined : record?.ping;
	const exitCode = expiry ? code || 1 : (record?.exitCode ?? code ?? 1);
	const output: SubagentOutput = lastReport(running) ?? exit.withoutReport(exitCode);
	const { summarySource, stoppedBeforeResult } = output;
	const summary = openQuestion ? withOpenQuestion(output.summary, openQuestion.message) : output.summary;

	return runResult(running, {
		summary: running.terminalSummaryReaped
			? `The caller's watcher sent SIGTERM after the child's final report stayed unchanged.\n\n${summary}`
			: summary,
		summarySource: running.terminalSummaryReaped ? "watcher-reaped" : summarySource,
		stoppedBeforeResult,
		exitCode,
		outputTokens: record?.outputTokens,
		...resolveFinalContextUsage(running, record),
		ping: exit.childAsked ? record?.ping : undefined,
		errorMessage: record?.reason === "error" ? record.errorMessage : undefined,
		...limitFields(running, expiry, exit.childAsked),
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
		timedOutDuring: undefined,
		endedInReportPhase: undefined,
	};

	return result;
}

export function limitStopResult(running: RunningSubagent, expiry: ExpiredTimeoutBudget) {
	return runResult(running, {
		...(lastReport(running) ?? { summary: "Sub-agent exited with code 1", summarySource: "runtime" }),
		exitCode: 1,
		outputTokens: MODE_FACTS[running.mode].unknownTokens,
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
		...recordReportPhaseEnd(running),
		endedInReportPhase: undefined,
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
		...recordReportPhaseEnd(running),
	});
}
