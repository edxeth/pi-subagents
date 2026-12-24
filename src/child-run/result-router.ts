import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompletedSubagentResult, RunningSubagent, SubagentPingMessageDetails, SubagentResult } from "../types.ts";
import {
	formatContextExitNotice,
	formatFinalContextUsage,
	formatResumableSessionRef,
	formatSessionRef,
} from "../observe/final-context-usage.ts";
import { type ChildUsageSink, recordChildRunUsage } from "../observe/child-run-usage.ts";
import { releaseSpawnWidthSlot } from "../launch/spawn-width.ts";
import {
	buildCompletedSubagentResult,
	cacheCompletedSubagentResult,
	clearSubagentShutdownTimer,
	hasRealSubagentOutput,
	runningSubagents,
} from "./state.ts";
import {
	formatTimeoutOutcome,
	formatTimeoutWrapUpOutcome,
	formatUnconfirmedResumeCaution,
	formatUnconfirmedStopWarning,
	getTimeoutResultDetails,
	getUnconfirmedStopDetails,
} from "./timeout/timeout-budget.ts";
import { formatBackgroundHostFallbackNote } from "./background-host-note.ts";
import { deliverWorktreeNote, withWorktreeNote } from "../worktree/lifecycle/worktree-delivery.ts";

type ParentMessageSink = Pick<ExtensionAPI, "sendMessage">;

type CompletedMessageDetails = Pick<
	CompletedSubagentResult,
	| "id"
	| "name"
	| "task"
	| "agent"
	| "mode"
	| "status"
	| "deliveryState"
	| "parentClosePolicy"
	| "blocking"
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

export interface RouteSubagentOutcomeOptions {
	pi: ParentMessageSink & ChildUsageSink;
	running: RunningSubagent;
	result: SubagentResult;
	formatElapsed: (elapsed: number) => string;
	updateWidget: () => void;
}

interface RoutedCompletionOutcome {
	kind: "completion";
	completed: CompletedSubagentResult;
}

interface RoutedPingOutcome {
	kind: "ping";
	delivered: boolean;
}

type RoutedSubagentOutcome = RoutedCompletionOutcome | RoutedPingOutcome;

export function routeSubagentOutcome(options: RouteSubagentOutcomeOptions) {
	const { pi, running, result, formatElapsed, updateWidget } = options;
	clearSubagentShutdownTimer(running);
	recordChildRunUsage(pi, running);

	if (result.ping) {
		runningSubagents.delete(running.id);
		updateWidget();

		if (running.allowSteerDelivery === false) {
			return { kind: "ping", delivered: false } satisfies RoutedSubagentOutcome;
		}

		deliverSubagentPing(pi, running, result, result.ping, formatElapsed);

		return { kind: "ping", delivered: true } satisfies RoutedSubagentOutcome;
	}

	const completed =
		running.allowSteerDelivery === false && !running.resultOwner
			? buildCompletedSubagentResult(running, result)
			: cacheCompletedSubagentResult(running, result);

	releaseSpawnWidthSlot(running);
	runningSubagents.delete(running.id);
	updateWidget();

	if (running.allowSteerDelivery === false) {
		return { kind: "completion", completed } satisfies RoutedSubagentOutcome;
	}

	return {
		kind: "completion",
		completed: deliverCompletedSubagentResult(pi, completed, formatElapsed),
	} satisfies RoutedSubagentOutcome;
}

export function deliverCompletedSubagentResult(
	pi: ParentMessageSink,
	completed: CompletedSubagentResult,
	formatElapsed: (elapsed: number) => string,
) {
	if (completed.deliveryState !== "detached" || completed.deliveredTo) {
		return completed;
	}

	completed.deliveredTo = "steer";
	const worktreeNote = deliverWorktreeNote(completed);
	const sessionRef = formatSessionRef(completed);
	const contextRef = getCompletedContextReference(completed);
	pi.sendMessage(
		{
			customType: "subagent_result",
			content:
				getCompletedSubagentContent(completed, formatElapsed, `${worktreeNote}${sessionRef}${contextRef}`) +
				formatUnconfirmedStopWarning(completed) +
				formatBackgroundHostFallbackNote(completed),
			display: true,
			details: getCompletedResultDetails(completed),
		},
		{ triggerTurn: true, deliverAs: "steer" },
	);

	return completed;
}

function getCompletedContextReference(completed: CompletedSubagentResult) {
	return completed.reportContextUsage === false
		? formatContextExitNotice(completed)
		: formatFinalContextUsage(completed);
}

function applyCompletedDetailExtras(details: CompletedMessageDetails, completed: CompletedSubagentResult) {
	if (completed.summarySource === "watcher-reaped") details.summarySource = completed.summarySource;

	if (completed.deliveryId) details.deliveryId = completed.deliveryId;

	if (completed.timeoutWrapUp) details.timeoutWrapUp = completed.timeoutWrapUp;

	if (completed.errorMessage) details.errorMessage = completed.errorMessage;
}

function getCompletedResultDetails(completed: CompletedSubagentResult) {
	const details: CompletedMessageDetails = {
		id: completed.id,
		name: completed.name,
		task: completed.task,
		agent: completed.agent,
		mode: completed.mode,
		status: completed.status,
		deliveryState: completed.deliveryState,
		parentClosePolicy: completed.parentClosePolicy,
		blocking: completed.blocking,
		async: completed.async,
		exitCode: completed.exitCode,
		elapsed: completed.elapsed,
		outputTokens: completed.outputTokens,
		contextTokens: completed.contextTokens,
		contextWindow: completed.contextWindow,
		sessionFile: completed.sessionFile,
		...getTimeoutResultDetails(completed),
	};

	applyCompletedDetailExtras(details, completed);

	return details;
}

function deliverSubagentPing(
	pi: ParentMessageSink,
	running: RunningSubagent,
	result: SubagentResult,
	ping: NonNullable<SubagentResult["ping"]>,
	formatElapsed: (elapsed: number) => string,
) {
	const sessionRef = result.sessionFile ? formatResumableSessionRef(result.sessionFile) : "";

	const worktreeNote = deliverWorktreeNote(result);

	const fallbackNote = formatBackgroundHostFallbackNote({
		name: running.name,
		backgroundHostFallback: result.backgroundHostFallback,
	});

	const details: SubagentPingMessageDetails = {
		id: running.id,
		name: ping.name,
		task: running.task,
		agent: running.agent,
		mode: running.mode,
		deliveryState: running.deliveryState,
		parentClosePolicy: running.parentClosePolicy,
		blocking: running.blocking,
		async: running.async ?? !running.blocking,
		elapsed: result.elapsed,
		outputTokens: result.outputTokens,
		sessionFile: result.sessionFile,
		message: withWorktreeNote(ping.message, worktreeNote) + fallbackNote,
		...getUnconfirmedStopDetails(result),
	};

	pi.sendMessage(
		{
			customType: "subagent_ping",
			content:
				`Sub-agent "${ping.name}" needs help (${formatElapsed(result.elapsed)}).\n\n${ping.message}${worktreeNote}${sessionRef}` +
				formatUnconfirmedStopWarning(result) +
				formatUnconfirmedResumeCaution(result) +
				fallbackNote,
			display: true,
			details,
		},
		{ triggerTurn: true, deliverAs: "steer" },
	);
}

function getCompletedSubagentContent(
	completed: CompletedSubagentResult,
	formatElapsed: (elapsed: number) => string,
	sessionRef: string,
) {
	if (completed.timedOut) {
		return `${formatTimeoutOutcome(
			{ ...completed, timedOut: completed.timedOut },
			hasRealSubagentOutput(completed),
			formatElapsed,
		)}${sessionRef}`;
	}

	if (completed.errorMessage) {
		return getProviderErrorContent(completed, formatElapsed, sessionRef);
	}

	if (completed.exitCode === 0 && completed.timeoutWrapUp) {
		return `${formatTimeoutWrapUpOutcome(
			{ ...completed, timeoutWrapUp: completed.timeoutWrapUp },
			formatElapsed,
		)}${sessionRef}`;
	}

	return getNormalCompletionContent(completed, formatElapsed, sessionRef);
}

function getProviderErrorContent(
	completed: CompletedSubagentResult,
	formatElapsed: (elapsed: number) => string,
	sessionRef: string,
) {
	const resultBody = hasRealSubagentOutput(completed)
		? `Last output before the failure (may be incomplete — verify before trusting):\n\n${completed.summary}`
		: completed.contextExhausted
			? `The subagent did not produce a result, and its context window is spent. ` +
				`A fresh subagent is usually better than resuming this session.`
			: `The subagent did not produce a result. You can retry by launching a new ` +
				`subagent or resume the session with subagent_resume.`;

	return (
		`Sub-agent "${completed.name}" failed after ${formatElapsed(completed.elapsed)} ` +
		`(provider/agent error — auto-retry exhausted).\n\n` +
		`Error: ${completed.errorMessage}\n\n${resultBody}${sessionRef}`
	);
}

function getNormalCompletionContent(
	completed: CompletedSubagentResult,
	formatElapsed: (elapsed: number) => string,
	sessionRef: string,
) {
	if (completed.exitCode !== 0) {
		return `Sub-agent "${completed.name}" failed after ${formatElapsed(completed.elapsed)} (exit ${completed.exitCode}).\n\n${completed.summary}${sessionRef}`;
	}

	return `Sub-agent "${completed.name}" completed (${formatElapsed(completed.elapsed)}).\n\n${completed.summary}${sessionRef}`;
}
