import { randomUUID } from "node:crypto";
import { inboxPathForSession } from "../messaging/inbox.ts";
import { unansweredChildQuestion } from "../messaging/questions/unanswered-child-questions.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";
import { operatorStopText, reportAwaitedPing, reportCompletedRun } from "./outcome-report.ts";
import { findTrackedSubagent, launchedSubagentResult, type TrackedSubagentMatch } from "./running-registry.ts";
import {
	cacheCompletedSubagentResult,
	completedSubagentResults,
	parentExitSignal,
	removeRunningSubagent,
	runningSubagents,
	type SubagentToolResult,
	widgetManager,
} from "./state.ts";
import { stopChildProcesses } from "./stop-running.ts";
import { refused } from "../text/refusal.ts";

interface WaitParams {
	id: string;
	timeout?: number;
	onTimeout?: "error" | "return_pending" | "detach" | "return";
}

interface WaitErrorExtra {
	id?: string;
	timeout?: number;
}

type WaitRaceOutcome =
	| { kind: "completed"; result: SubagentResult }
	| { kind: "timeout" }
	| { kind: "interrupted" }
	| { kind: "parent-exit" };

function getSubagentWaitErrorResult(message: string, error: string, extra: WaitErrorExtra = {}) {
	return {
		content: [{ type: "text", text: message }],
		details: { error, ...extra },
	} satisfies SubagentToolResult;
}

function getWaitRejection(match: Exclude<TrackedSubagentMatch, { error: string }>) {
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

	const question = running && unansweredChildQuestion(inboxPathForSession(running.sessionFile), running.startTime);

	if (running && question) {
		const { questionId, replyState } = question;

		return getSubagentWaitErrorResult(
			refused(
				`sub-agent "${running.name}" asked you question ${questionId} and may be waiting for your answer, so waiting for its result could wait until its reply deadline.${replyState ? ` ${replyState}` : ""} Answer it with subagent_message (to "${running.id}", reply_to "${questionId}"). This call does not wait for its result.`,
			),
			"question_open",
			{ id: running.id },
		);
	}

	return undefined;
}

function awaitedResult(completed: CompletedSubagentResult) {
	completed.deliveryState = "awaited";
	completed.deliveredTo = "wait";

	const { text, summary, details } = reportCompletedRun(
		completed,
		completed.status === "cancelled" ? "was cancelled" : completed.status,
	);

	return {
		content: [{ type: "text", text }],
		details: { ...details, autoExit: completed.autoExit, summary },
	} satisfies SubagentToolResult;
}

function getWaitCompletionResult(running: RunningSubagent, result: SubagentResult) {
	const { ping } = result;

	if (ping) {
		const { text, details } = reportAwaitedPing(running, { ...result, ping });

		return { content: [{ type: "text", text }], details } satisfies SubagentToolResult;
	}

	return awaitedResult(completedSubagentResults.get(running.id) ?? cacheCompletedSubagentResult(running, result));
}

function getWaitTimeoutResult(params: WaitParams, running: RunningSubagent) {
	if ((params.onTimeout ?? "error") === "error") {
		return getSubagentWaitErrorResult(`Timed out waiting for sub-agent "${running.name}".`, "timeout", {
			id: running.id,
			timeout: params.timeout,
		});
	}

	return {
		content: [{ type: "text", text: `Sub-agent "${running.name}" is still running.` }],
		details: {
			id: running.id,
			status: "pending" as const,
			deliveryState: "detached" as const,
			timeout: params.timeout,
		},
	} satisfies SubagentToolResult;
}

function parentExitWaitResult(running: RunningSubagent) {
	return getSubagentWaitErrorResult(
		`Waiting for sub-agent "${running.name}" ended because this session is ending; its parent-close-policy decides whether it keeps running.`,
		"interrupted",
		{ id: running.id },
	);
}

async function stopInterruptedRun(running: RunningSubagent) {
	await stopChildProcesses(running);
	removeRunningSubagent(running);

	return getSubagentWaitErrorResult(`Waiting for sub-agent "${running.name}" was interrupted.`, "interrupted", {
		id: running.id,
	});
}

function claimResult(running: RunningSubagent) {
	const ownerId = `wait:${randomUUID()}`;
	running.resultOwner = { kind: "wait", ownerId };
	running.allowSteerDelivery = false;
	running.deliveryState = "awaited";
	widgetManager.update();

	return ownerId;
}

function releaseResult(running: RunningSubagent, ownerId: string) {
	if (runningSubagents.get(running.id) !== running) return;

	if (running.resultOwner?.kind !== "wait" || running.resultOwner.ownerId !== ownerId) return;
	running.resultOwner = undefined;
	running.allowSteerDelivery = true;
	running.deliveryState = "detached";
	widgetManager.update();
}

function rethrowWithOperatorStop(running: RunningSubagent, failure: Error): never {
	if (running.operatorStop === undefined) throw failure;

	throw new Error(failure.message + operatorStopText(running.operatorStop, "requested"), { cause: failure });
}

async function raceSubagentCompletion(
	params: WaitParams,
	running: RunningSubagent,
	completionPromise: Promise<SubagentResult>,
	signal: AbortSignal | undefined,
) {
	const ownerId = claimResult(running);
	const parentExit = parentExitSignal();

	if (parentExit.aborted) {
		releaseResult(running, ownerId);

		return parentExitWaitResult(running);
	}

	if (signal?.aborted) return stopInterruptedRun(running);

	const raceOver = new AbortController();
	const { timeout } = params;

	// WARNING: every listener is registered before the first await, or an abort that lands in between skips the race.
	const outcome = await new Promise<WaitRaceOutcome>((resolve, reject) => {
		const listening = { once: true, signal: raceOver.signal };

		completionPromise
			.catch((failure: Error) => rethrowWithOperatorStop(running, failure))
			.then((result) => resolve({ kind: "completed", result }), reject);
		parentExit.addEventListener("abort", () => resolve({ kind: "parent-exit" }), listening);
		signal?.addEventListener("abort", () => resolve({ kind: "interrupted" }), listening);

		if (timeout && timeout > 0) {
			const timer = setTimeout(() => resolve({ kind: "timeout" }), timeout * 1000);
			raceOver.signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
		}
	}).finally(() => raceOver.abort());

	if (outcome.kind === "completed") return getWaitCompletionResult(running, outcome.result);

	releaseResult(running, ownerId);

	if (outcome.kind === "parent-exit") return parentExitWaitResult(running);

	if (outcome.kind === "interrupted") return stopInterruptedRun(running);

	return getWaitTimeoutResult(params, running);
}

export async function waitForSubagent(params: WaitParams, signal?: AbortSignal) {
	const match = findTrackedSubagent(params.id);

	if (match.error !== undefined) return getSubagentWaitErrorResult(match.error, "not_found", { id: params.id });
	const rejection = getWaitRejection(match);

	if (rejection) return rejection;

	if (match.cached) return awaitedResult(match.cached);

	const running = match.running;

	if (!running.completionPromise) {
		return getSubagentWaitErrorResult(`Sub-agent "${running.name}" is missing completion tracking.`, "not_found", {
			id: running.id,
		});
	}

	return raceSubagentCompletion(params, running, running.completionPromise, signal);
}

// WARNING: only a launch marks its run here: a later wait can time out and hand a child of an earlier build back to that build's reporter.
export async function getLaunchedSubagentResult(running: RunningSubagent, signal?: AbortSignal) {
	running.honorsOperatorStop = true;

	return launchedSubagentResult(running, (id) => waitForSubagent({ id }, signal));
}
