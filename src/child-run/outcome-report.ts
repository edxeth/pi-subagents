import { formatFinalContextUsage, formatResumableSessionRef, formatSessionRef } from "./final-context-usage.ts";
import { formatElapsed } from "../text/elapsed-format.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult, SubagentTimeoutKind } from "../types.ts";
import { deliverWorktreeNote, withWorktreeNote } from "../worktree/lifecycle/worktree-delivery.ts";
import { formatBackgroundHostFallbackNote } from "./background-host-note.ts";
import { isAsyncRun } from "./outstanding-work.ts";
import { hasRealSubagentOutput } from "./state.ts";
import {
	formatTimeoutOutcome,
	formatTimeoutWrapUpOutcome,
	formatUnconfirmedResumeCaution,
	formatUnconfirmedStopWarning,
	getTimeoutResultDetails,
	getUnconfirmedStopDetails,
} from "./timeout/timeout-messages.ts";

export const SUBAGENT_RESULT_MESSAGE_TYPE = "subagent_result";

export const SUBAGENT_PING_MESSAGE_TYPE = "subagent_ping";

type OutcomeVerdict = "completed" | "failed" | "was cancelled";

type CompletedRunDetails = Pick<
	CompletedSubagentResult,
	| "id"
	| "name"
	| "agent"
	| "mode"
	| "status"
	| "deliveryState"
	| "parentClosePolicy"
	| "async"
	| "exitCode"
	| "elapsed"
	| "outputTokens"
	| "contextTokens"
	| "contextWindow"
	| "sessionFile"
	| "deliveryId"
	| "timeoutWrapUp"
	| "errorMessage"
	| "summarySource"
> &
	ReturnType<typeof getTimeoutResultDetails>;

interface CompletedRunReport {
	text: string;
	summary: string;
	details: CompletedRunDetails;
}

function formatProviderFailure(completed: CompletedSubagentResult) {
	const body = hasRealSubagentOutput(completed)
		? `Last output before the failure (may be incomplete — verify before trusting):\n\n${completed.summary}`
		: completed.contextExhausted
			? "The subagent did not produce a result, and its context window is spent. " +
				"A fresh subagent is usually better than resuming this session."
			: "The subagent did not produce a result. You can retry by launching a new " +
				"subagent or resume the session with subagent_resume.";

	return (
		`Sub-agent "${completed.name}" failed after ${formatElapsed(completed.elapsed)} ` +
		`(provider/agent error — auto-retry exhausted).\n\n` +
		`Error: ${completed.errorMessage}\n\n${body}`
	);
}

function hasTimedOut(
	completed: CompletedSubagentResult,
): completed is CompletedSubagentResult & { timedOut: SubagentTimeoutKind } {
	return completed.timedOut !== undefined;
}

function formatOutcome(completed: CompletedSubagentResult, verdict: OutcomeVerdict) {
	const { name, elapsed, exitCode, summary, timeoutWrapUp } = completed;

	if (hasTimedOut(completed)) return formatTimeoutOutcome(completed, hasRealSubagentOutput(completed));

	if (completed.errorMessage) return formatProviderFailure(completed);

	if (exitCode === 0 && timeoutWrapUp) return formatTimeoutWrapUpOutcome({ name, elapsed, summary, timeoutWrapUp });

	return verdict === "completed"
		? `Sub-agent "${name}" completed (${formatElapsed(elapsed)}).\n\n${summary}`
		: `Sub-agent "${name}" ${verdict} after ${formatElapsed(elapsed)} (exit ${exitCode}).\n\n${summary}`;
}

function completedRunDetails(completed: CompletedSubagentResult) {
	const details: CompletedRunDetails = {
		id: completed.id,
		name: completed.name,
		agent: completed.agent,
		mode: completed.mode,
		status: completed.status,
		deliveryState: completed.deliveryState,
		parentClosePolicy: completed.parentClosePolicy,
		async: completed.async,
		exitCode: completed.exitCode,
		elapsed: completed.elapsed,
		outputTokens: completed.outputTokens,
		contextTokens: completed.contextTokens,
		contextWindow: completed.contextWindow,
		sessionFile: completed.sessionFile,
		...getTimeoutResultDetails(completed),
	};

	if (completed.summarySource === "watcher-reaped") details.summarySource = completed.summarySource;

	if (completed.deliveryId) details.deliveryId = completed.deliveryId;

	if (completed.timeoutWrapUp) details.timeoutWrapUp = completed.timeoutWrapUp;

	if (completed.errorMessage) details.errorMessage = completed.errorMessage;

	return details;
}

// WARNING: call it once per delivery: it records that the run's worktree handoff reached the parent.
export function reportCompletedRun(completed: CompletedSubagentResult, verdict: OutcomeVerdict) {
	const worktreeNote = deliverWorktreeNote(completed);
	const fallbackNote = formatBackgroundHostFallbackNote(completed);

	const contextNote = formatFinalContextUsage(completed);

	return {
		text:
			formatOutcome(completed, verdict) +
			worktreeNote +
			formatSessionRef(completed) +
			contextNote +
			formatUnconfirmedStopWarning(completed) +
			fallbackNote,
		summary: withWorktreeNote(completed.summary, worktreeNote) + fallbackNote,
		details: completedRunDetails(completed),
	} satisfies CompletedRunReport;
}

export type SubagentPingResult = SubagentResult & { ping: NonNullable<SubagentResult["ping"]> };

interface PingNotes {
	worktree: string;
	stopWarning: string;
	fallback: string;
}

function pingReport(running: RunningSubagent, result: SubagentPingResult) {
	const notes: PingNotes = {
		worktree: deliverWorktreeNote(result),
		stopWarning: formatUnconfirmedStopWarning(result),
		fallback: formatBackgroundHostFallbackNote({
			name: running.name,
			backgroundHostFallback: result.backgroundHostFallback,
		}),
	};

	const details = {
		id: running.id,
		agent: running.agent,
		async: isAsyncRun(running),
		elapsed: result.elapsed,
		outputTokens: result.outputTokens,
		sessionFile: result.sessionFile,
		message: withWorktreeNote(result.ping.message, notes.worktree) + notes.fallback,
		...getUnconfirmedStopDetails(result),
	};

	return { notes, details };
}

export function reportSteeredPing(running: RunningSubagent, result: SubagentPingResult) {
	const { ping, elapsed, sessionFile } = result;
	const { notes, details } = pingReport(running, result);

	return {
		text:
			`Sub-agent "${ping.name}" needs help (${formatElapsed(elapsed)}).\n\n${ping.message}` +
			notes.worktree +
			(sessionFile ? formatResumableSessionRef(sessionFile) : "") +
			notes.stopWarning +
			formatUnconfirmedResumeCaution(result) +
			notes.fallback,
		details: {
			...details,
			name: ping.name,
			task: running.task,
			mode: running.mode,
			deliveryState: running.deliveryState,
			parentClosePolicy: running.parentClosePolicy,
			blocking: running.blocking,
		},
	};
}

export function reportAwaitedPing(running: RunningSubagent, result: SubagentPingResult) {
	const { ping, elapsed, sessionFile } = result;
	const { notes, details } = pingReport(running, result);

	const resume = sessionFile
		? `Resume it with subagent_resume using sessionFile ${sessionFile}.${formatUnconfirmedResumeCaution(result)}`
		: "It kept no session file, so it cannot be resumed; launch a new subagent.";

	return {
		text:
			`Sub-agent "${running.name}" requested help and exited after ${formatElapsed(elapsed)}. ${resume}` +
			`\n\nMessage from the subagent:\n${ping.message}` +
			notes.worktree +
			notes.stopWarning +
			notes.fallback,
		details: { ...details, name: running.name, status: "pinged" as const, deliveryState: "awaited" as const },
	};
}
