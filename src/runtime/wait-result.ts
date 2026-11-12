import { randomUUID } from "node:crypto";
import type {
	CompletedSubagentResult,
	DeliveryState,
	RunningSubagent,
	SubagentPingMessageDetails,
	SubagentResult,
	WaitParams,
} from "../types.ts";
import { formatContextExitNotice, formatFinalContextUsage, formatSessionRef } from "./final-context-usage.ts";
import { hasRealSubagentOutput, type SubagentToolResult } from "./state.ts";
import type { TrackedSubagentMatch, WaitRuntime } from "./wait.ts";
import {
	formatTimeoutOutcome,
	formatTimeoutWrapUpOutcome,
	formatUnconfirmedResumeCaution,
	formatUnconfirmedStopWarning,
	getTimeoutResultDetails,
} from "./timeout-budget.ts";
import { formatElapsed } from "./elapsed-format.ts";
import { inboxPathForSession } from "../session/inbox.ts";
import { unansweredChildQuestion } from "./unanswered-child-questions.ts";
import { formatBackgroundHostFallbackNote } from "./background-host-note.ts";
import { deliverWorktreeNote, withWorktreeNote } from "./worktree-delivery.ts";

type CompletedWaitDetails = Pick<
	CompletedSubagentResult,
	| "id"
	| "name"
	| "agent"
	| "status"
	| "mode"
	| "parentClosePolicy"
	| "async"
	| "autoExit"
	| "exitCode"
	| "elapsed"
	| "outputTokens"
	| "contextTokens"
	| "contextWindow"
	| "summary"
	| "sessionFile"
	| "deliveryId"
	| "timeoutWrapUp"
	| "errorMessage"
	| "summarySource"
> &
	ReturnType<typeof getTimeoutResultDetails> & { deliveryState: "awaited" };

interface WaitErrorExtra {
	id?: string;
	timeout?: number;
}

interface WaitCompletedRace {
	kind: "completed";
	result: SubagentResult;
}

interface WaitTimeoutRace {
	kind: "timeout";
}

interface WaitInterruptedRace {
	kind: "interrupted";
}

interface WaitParentExitRace {
	kind: "parent-exit";
}

type WaitRaceOutcome = WaitCompletedRace | WaitTimeoutRace | WaitInterruptedRace | WaitParentExitRace;

/** Handles the race arms register so the finally block can clear them. */
interface WaitRaceHandles {
	timeout?: ReturnType<typeof setTimeout>;
	abortCleanup?: () => void;
	parentExitCleanup?: () => void;
}

/** A wait without a positive timeout never races a deadline. */
function pushWaitTimeoutRace(
	races: Array<Promise<WaitRaceOutcome>>,
	seconds: number | undefined,
	handles: WaitRaceHandles,
): void {
	if (!seconds || seconds <= 0) return;

	races.push(
		new Promise((resolve) => {
			handles.timeout = setTimeout(() => resolve({ kind: "timeout" as const }), seconds * 1000);
		}),
	);
}

function getSubagentWaitPingResult(
	running: RunningSubagent,
	result: SubagentResult,
	deliveryState: DeliveryState,
): SubagentToolResult {
	const worktreeNote = deliverWorktreeNote(result);

	const fallbackNote = formatBackgroundHostFallbackNote({
		name: running.name,
		backgroundHostFallback: result.backgroundHostFallback,
	});

	const details: SubagentPingMessageDetails & { status: "pinged" } = {
		id: running.id,
		name: running.name,
		agent: running.agent,
		status: "pinged" as const,
		deliveryState,
		async: running.async !== false,
		elapsed: result.elapsed,
		outputTokens: result.outputTokens,
		sessionFile: result.sessionFile,
		message: withWorktreeNote(result.ping?.message ?? "", worktreeNote) + fallbackNote,
	};

	if (result.timeoutKillFailed) details.timeoutKillFailed = true;

	return {
		content: [
			{
				type: "text",
				text:
					`Sub-agent "${running.name}" requested help and exited. ` +
					`Resume it with subagent_resume using sessionFile ${result.sessionFile ?? "(missing)"}.` +
					formatUnconfirmedResumeCaution(result) +
					`\n\nMessage from the subagent:\n${result.ping?.message ?? ""}` +
					worktreeNote +
					formatUnconfirmedStopWarning(result) +
					fallbackNote,
			},
		],
		details,
	};
}

/** Failure body: what the parent can still do with a session that errored out. */
function formatWaitFailureBody(cached: CompletedSubagentResult): string {
	return hasRealSubagentOutput(cached)
		? `Last output before the failure (may be incomplete — verify before trusting):\n\n${cached.summary}`
		: cached.contextExhausted
			? `The subagent did not produce a result, and its context window is spent. ` +
				`A fresh subagent is usually better than resuming this session.`
			: `The subagent did not produce a result. You can retry by spawning a new ` +
				`subagent or resume the session with subagent_resume.`;
}

function formatWaitPlainOutcome(cached: CompletedSubagentResult, refs: string): string {
	const verb = cached.status === "completed" ? "completed" : cached.status === "cancelled" ? "was cancelled" : "failed";

	return cached.status === "completed"
		? `Sub-agent "${cached.name}" completed (${formatElapsed(cached.elapsed)}).\n\n${cached.summary}${refs}`
		: `Sub-agent "${cached.name}" ${verb} (exit ${cached.exitCode}).\n\n${cached.summary}${refs}`;
}

function getSubagentWaitSuccessResult(cached: CompletedSubagentResult): SubagentToolResult {
	// Rendered once: the delivery is recorded once, and the model and the expanded view show the same notes.
	const worktreeNote = deliverWorktreeNote(cached);
	const fallbackNote = formatBackgroundHostFallbackNote(cached);

	const text = formatWaitSuccessText(cached, worktreeNote) + formatUnconfirmedStopWarning(cached) + fallbackNote;

	const details: CompletedWaitDetails = {
		id: cached.id,
		name: cached.name,
		agent: cached.agent,
		status: cached.status,
		mode: cached.mode,
		parentClosePolicy: cached.parentClosePolicy,
		deliveryState: "awaited",
		async: cached.async,
		autoExit: cached.autoExit,
		exitCode: cached.exitCode,
		elapsed: cached.elapsed,
		outputTokens: cached.outputTokens,
		contextTokens: cached.contextTokens,
		contextWindow: cached.contextWindow,
		summary: withWorktreeNote(cached.summary, worktreeNote) + fallbackNote,
		sessionFile: cached.sessionFile,
		...getTimeoutResultDetails(cached),
	};

	if (cached.summarySource === "watcher-reaped") details.summarySource = cached.summarySource;

	if (cached.deliveryId) details.deliveryId = cached.deliveryId;

	if (cached.timeoutWrapUp) details.timeoutWrapUp = cached.timeoutWrapUp;

	if (cached.errorMessage) details.errorMessage = cached.errorMessage;

	return { content: [{ type: "text", text }], details };
}

/** Precedence for a completed wait's body: a budget kill, then a failure
 * after exhausted retries, then a completed wrap-up, then the plain outcome. */
function formatWaitSuccessText(cached: CompletedSubagentResult, worktreeNote: string): string {
	// The worktree note follows the outcome whatever the child reported, also when it produced nothing.
	const noteAndSessionRef = `${worktreeNote}${formatSessionRef(cached)}`;

	const contextRef =
		cached.reportContextUsage === false ? formatContextExitNotice(cached) : formatFinalContextUsage(cached);

	if (cached.timedOut) {
		// A budget kill is the dominant fact about this run: without it the parent
		// reads an ordinary non-zero exit and retries the same runaway.
		return `${formatTimeoutOutcome(
			{ ...cached, timedOut: cached.timedOut },
			hasRealSubagentOutput(cached),
			formatElapsed,
		)}${noteAndSessionRef}${contextRef}`;
	}

	if (cached.errorMessage) {
		return (
			`Sub-agent "${cached.name}" failed after ${formatElapsed(cached.elapsed)} ` +
			`(provider/agent error — auto-retry exhausted).\n\n` +
			`Error: ${cached.errorMessage}\n\n${formatWaitFailureBody(cached)}${noteAndSessionRef}${contextRef}`
		);
	}

	if (cached.exitCode === 0 && cached.timeoutWrapUp) {
		return `${formatTimeoutWrapUpOutcome(
			{ ...cached, timeoutWrapUp: cached.timeoutWrapUp },
			formatElapsed,
		)}${noteAndSessionRef}${contextRef}`;
	}

	return formatWaitPlainOutcome(cached, `${noteAndSessionRef}${contextRef}`);
}

function getSubagentWaitErrorResult(message: string, error: string, extra: WaitErrorExtra = {}): SubagentToolResult {
	return {
		content: [{ type: "text", text: message }],
		details: { error, ...extra },
	};
}

/**
 * Ownership preconditions that turn a wait into an immediate error result: a
 * cached result owned by another call, or a live subagent that another wait or
 * delivery already owns.
 */
function getWaitRejection(match: Exclude<TrackedSubagentMatch, { error: string }>): SubagentToolResult | undefined {
	const cached = match.cached;

	if (cached && cached.deliveryState !== "detached" && !cached.deliveredTo) {
		return getSubagentWaitErrorResult(
			`Sub-agent "${cached.name}" is already owned by another synchronization call.`,
			"already_owned",
			{ id: cached.id },
		);
	}

	const running = match.running;

	if (running?.resultOwner) {
		return getSubagentWaitErrorResult(
			`Sub-agent "${running.name}" is already owned by another synchronization call.`,
			"already_owned",
			{ id: running.id },
		);
	}

	// A wait cycle (ticket 14): the child may be waiting for this session's answer while this session waits for it.
	// Only a launch or resume calls this wait, so the child asked after it started and before the wait: in practice,
	// while later children of its batch still launched. A question from an earlier run of the child refuses nothing.
	const question = running && unansweredChildQuestion(inboxPathForSession(running.sessionFile), running.startTime);

	if (running && question) {
		const { questionId, replyState } = question;

		return getSubagentWaitErrorResult(
			`Refused: sub-agent "${running.name}" asked you question ${questionId} and may be waiting for your answer, so waiting for its result could wait until its reply deadline.${replyState ? ` ${replyState}` : ""} Answer it with subagent_message (to "${running.id}", reply_to "${questionId}"). This call does not wait for its result.`,
			"question_open",
			{ id: running.id },
		);
	}

	return undefined;
}

function getWaitCompletionResult(
	runtime: WaitRuntime,
	running: RunningSubagent,
	result: SubagentResult,
): SubagentToolResult {
	if (result.ping) return getSubagentWaitPingResult(running, result, "awaited");

	const completed =
		runtime.completedSubagentResults.get(running.id) ?? runtime.cacheCompletedSubagentResult(running, result);

	completed.deliveryState = "awaited";
	completed.deliveredTo = "wait";

	return getSubagentWaitSuccessResult(completed);
}

/** A wait timeout either reports the sub-agent as still running (return-like
 * policies) or fails the wait. Detach ownership stays with the caller. */
function getWaitTimeoutResult(params: WaitParams, running: RunningSubagent): SubagentToolResult {
	if (params.onTimeout === "return_pending" || params.onTimeout === "detach" || params.onTimeout === "return") {
		return {
			content: [
				{
					type: "text",
					text: `Sub-agent "${running.name}" is still running.`,
				},
			],
			details: {
				id: running.id,
				status: "pending" as const,
				deliveryState: "detached" as const,
				timeout: params.timeout,
			},
		};
	}

	return getSubagentWaitErrorResult(`Timed out waiting for sub-agent "${running.name}".`, "timeout", {
		id: running.id,
		timeout: params.timeout,
	});
}

async function stopInterruptedWait(runtime: WaitRuntime, running: RunningSubagent): Promise<void> {
	await runtime.stopRunningSubagent(running);
	runtime.runningSubagents.delete(running.id);
	runtime.updateWidget();
}

function releaseSubagentWaitOwnership(runtime: WaitRuntime, running: RunningSubagent, ownerId: string): void {
	if (runtime.runningSubagents.get(running.id) !== running) return;

	if (running.resultOwner?.kind !== "wait") return;

	if (running.resultOwner.ownerId !== ownerId) return;
	running.resultOwner = undefined;
	running.allowSteerDelivery = true;
	running.deliveryState = "detached";
	runtime.updateWidget();
}

/**
 * The parent's session ends while it waits, for example on SIGTERM to a print-mode parent: Pi waits until the run
 * is idle before the session ends, so the wait must end first. The child is not stopped here; the parent's exit
 * work applies its parent-close policy.
 */
function pushParentExitRace(
	races: Array<Promise<WaitRaceOutcome>>,
	handles: WaitRaceHandles,
	signal: AbortSignal,
): void {
	races.push(
		new Promise((resolve) => {
			const onExit = () => resolve({ kind: "parent-exit" as const });
			signal.addEventListener("abort", onExit, { once: true });
			handles.parentExitCleanup = () => signal.removeEventListener("abort", onExit);
		}),
	);
}

function parentExitWaitResult(running: RunningSubagent): SubagentToolResult {
	return getSubagentWaitErrorResult(
		`Waiting for sub-agent "${running.name}" ended because this session is ending; its parent-close-policy decides whether it keeps running.`,
		"interrupted",
		{ id: running.id },
	);
}

function interruptedWaitResult(running: RunningSubagent): SubagentToolResult {
	return getSubagentWaitErrorResult(`Waiting for sub-agent "${running.name}" was interrupted.`, "interrupted", {
		id: running.id,
	});
}

function awaitCachedSubagentResult(cached: CompletedSubagentResult): SubagentToolResult {
	cached.deliveryState = "awaited";
	cached.deliveredTo = "wait";

	return getSubagentWaitSuccessResult(cached);
}

/** Race the completion promise against the timeout and abort signals, then
 * translate the winning arm into the parent-visible result. */
/** Register the abort arm of the wait race; the first abort resolves it. */
function pushWaitAbortRace(
	races: Array<Promise<WaitRaceOutcome>>,
	handles: WaitRaceHandles,
	signal: AbortSignal,
): void {
	races.push(
		new Promise((resolve) => {
			const onAbort = () => resolve({ kind: "interrupted" as const });
			signal.addEventListener("abort", onAbort, { once: true });
			handles.abortCleanup = () => signal.removeEventListener("abort", onAbort);
		}),
	);
}

async function raceSubagentCompletion(
	params: WaitParams,
	runtime: WaitRuntime,
	running: RunningSubagent,
	completionPromise: Promise<SubagentResult>,
	signal: AbortSignal | undefined,
	ownerId: string,
	handles: WaitRaceHandles,
): Promise<SubagentToolResult> {
	const races: Array<Promise<WaitRaceOutcome>> = [
		completionPromise.then((result) => ({ kind: "completed" as const, result })),
	];

	pushWaitTimeoutRace(races, params.timeout, handles);

	if (runtime.parentExitSignal.aborted) {
		releaseSubagentWaitOwnership(runtime, running, ownerId);

		return parentExitWaitResult(running);
	}

	pushParentExitRace(races, handles, runtime.parentExitSignal);

	if (signal) {
		// The abort listener must register before this first await: an abort that
		// lands between the call and here has to win the race, not skip it.
		if (signal.aborted) {
			await stopInterruptedWait(runtime, running);

			return interruptedWaitResult(running);
		}

		pushWaitAbortRace(races, handles, signal);
	}

	const outcome = await Promise.race(races);

	if (outcome.kind === "completed") {
		return getWaitCompletionResult(runtime, running, outcome.result);
	}

	releaseSubagentWaitOwnership(runtime, running, ownerId);

	if (outcome.kind === "parent-exit") return parentExitWaitResult(running);

	if (outcome.kind === "interrupted") {
		await stopInterruptedWait(runtime, running);

		return interruptedWaitResult(running);
	}

	return getWaitTimeoutResult(params, running);
}

export async function waitForSubagentResult(
	params: WaitParams,
	runtime: WaitRuntime,
	signal?: AbortSignal,
): Promise<SubagentToolResult> {
	const match = runtime.findTrackedSubagent(params.id);

	if (match.error !== undefined) return getSubagentWaitErrorResult(match.error, "not_found", { id: params.id });
	const rejection = getWaitRejection(match);

	if (rejection) return rejection;

	if (match.cached) return awaitCachedSubagentResult(match.cached);

	const running = match.running;

	if (!running.completionPromise) {
		return getSubagentWaitErrorResult(`Sub-agent "${running.name}" is missing completion tracking.`, "not_found", {
			id: running.id,
		});
	}

	const ownerId = `wait:${randomUUID()}`;
	running.resultOwner = { kind: "wait", ownerId };
	running.allowSteerDelivery = false;
	running.deliveryState = "awaited";
	runtime.updateWidget();

	const handles: WaitRaceHandles = {};

	try {
		return await raceSubagentCompletion(params, runtime, running, running.completionPromise, signal, ownerId, handles);
	} finally {
		if (handles.timeout) clearTimeout(handles.timeout);
		handles.abortCleanup?.();
		handles.parentExitCleanup?.();
	}
}
