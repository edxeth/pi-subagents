import { type ParentMessageSink, suspendParentDelivery } from "../messaging/parent-delivery.ts";
import type { ParentClosePolicy, RunningSubagent } from "../types.ts";
import { isVerifiedRun } from "./outstanding-work.ts";
import { clearSubagentShutdownTimer, completedSubagentResults, runningSubagents, widgetManager } from "./state.ts";
import { type CloseRunningSurface, closeRunningSurface } from "./stop-running.ts";
import { createProcessGroupInspector } from "../process/process-group-liveness.ts";
import { armGroupKill, signalChildGroup, STOP_CONFIRM_MS, STOP_ESCALATION_MS } from "../process/process-group-stop.ts";
import {
	abandonWorktreeRun,
	handOverWorktreeRun,
	limitWorktreeRunEnd,
} from "../worktree/lifecycle/worktree-run-end.ts";

type ParentShutdownAction = "terminate" | "continue";

interface ShutdownSubagentsOptions {
	escalationMs?: number;
	worktreeCaptureBudgetMs?: number;
	closeSurface?: CloseRunningSurface;
}

export const WORKTREE_CAPTURE_BUDGET_MS = STOP_ESCALATION_MS + STOP_CONFIRM_MS + 4000;

async function settleWorktreeRuns(runs: RunningSubagent[], continued: RunningSubagent[], budgetMs: number) {
	const failures: string[] = [];

	for (const run of continued) {
		try {
			// oxlint-disable-next-line eslint/no-await-in-loop -- One claim at a time keeps the failure list in order.
			await handOverWorktreeRun(run);
		} catch (error) {
			failures.push(`${run.worktree?.recordsFolder}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	const budgetReason = `the parent exited and its shutdown budget of ${budgetMs} ms ran out`;
	const deadline = Date.now() + budgetMs;

	for (const run of runs) limitWorktreeRunEnd(run, deadline, budgetReason);

	let timer: ReturnType<typeof setTimeout> | undefined;

	const budget = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, budgetMs);
	});

	const watched = runs.flatMap((run) => (run.completionPromise ? [run.completionPromise] : []));

	await Promise.race([Promise.allSettled(watched), budget]);
	clearTimeout(timer);

	const reason = `${budgetReason} before the child was proven stopped and captured`;

	const givenUp = await Promise.allSettled(runs.map((run) => abandonWorktreeRun(run, reason)));

	givenUp.forEach((outcome, index) => {
		if (outcome.status === "fulfilled") return;

		const { reason: error } = outcome;

		failures.push(`${runs[index]?.worktree?.recordsFolder}: ${error instanceof Error ? error.message : String(error)}`);
	});

	if (failures.length > 0)
		console.warn(`[pi-subagents] giving up child worktrees at parent exit failed: ${failures.join("; ")}`);
}

function detachFromParent(running: RunningSubagent) {
	clearSubagentShutdownTimer(running);
	running.allowSteerDelivery = false;
	running.resultOwner = undefined;
	running.deliveryState = "detached";
}

export function releaseVerifiedRunsForReload() {
	for (const agent of runningSubagents.values()) {
		if (!isVerifiedRun(agent)) continue;

		detachFromParent(agent);
		runningSubagents.delete(agent.id);
	}
}

export function keepSubagentsAcrossReload(pi: ParentMessageSink) {
	suspendParentDelivery(pi);
	widgetManager.detachContext();
	releaseVerifiedRunsForReload();
}

function abortBackgroundSubagent(running: RunningSubagent, escalationMs: number) {
	if (running.abortController) {
		running.abortController.abort();

		return;
	}

	const pid = running.childProcess?.pid;
	const send = (signal: NodeJS.Signals) => signalChildGroup(running, signal);
	send("SIGTERM");

	if (!pid) return;
	clearSubagentShutdownTimer(running);
	running.shutdownTimer = armGroupKill(pid, createProcessGroupInspector(), send, escalationMs);
	running.shutdownTimer.unref();
}

async function terminateInteractiveSubagent(running: RunningSubagent, closeSurface: CloseRunningSurface) {
	running.abortController?.abort();

	try {
		await closeSurface(running);
	} catch (error) {
		running.stopUnprovenReason = `closing its pane at parent exit failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

export async function shutdownSubagentsForParentExit(options: ShutdownSubagentsOptions = {}) {
	const { escalationMs = STOP_ESCALATION_MS, closeSurface = closeRunningSurface } = options;
	const worktreeRuns: RunningSubagent[] = [];
	const continuedWorktreeRuns: RunningSubagent[] = [];

	const actions: Array<{
		id: string;
		policy: ParentClosePolicy;
		action: ParentShutdownAction;
	}> = [];

	for (const agent of runningSubagents.values()) {
		detachFromParent(agent);

		if (agent.parentClosePolicy === "continue") {
			if (agent.worktree) continuedWorktreeRuns.push(agent);
			agent.detachWatch?.();

			actions.push({
				id: agent.id,
				policy: agent.parentClosePolicy,
				action: "continue",
			});
			continue;
		}

		actions.push({
			id: agent.id,
			policy: agent.parentClosePolicy,
			action: "terminate",
		});

		if (agent.worktree) worktreeRuns.push(agent);

		if (agent.mode === "interactive") {
			// oxlint-disable-next-line eslint/no-await-in-loop -- Children close one at a time; each action is recorded before its surface is closed.
			await terminateInteractiveSubagent(agent, closeSurface);
		} else {
			abortBackgroundSubagent(agent, escalationMs);
		}
	}

	runningSubagents.clear();
	completedSubagentResults.clear();
	widgetManager.update();

	if (worktreeRuns.length > 0 || continuedWorktreeRuns.length > 0) {
		await settleWorktreeRuns(
			worktreeRuns,
			continuedWorktreeRuns,
			options.worktreeCaptureBudgetMs ?? WORKTREE_CAPTURE_BUDGET_MS,
		);
	}

	return actions;
}
