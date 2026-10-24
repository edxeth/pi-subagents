import type { CompletedSubagentResult, ParentClosePolicy, ParentShutdownAction, RunningSubagent } from "../types.ts";
import { clearSubagentShutdownTimer } from "./state.ts";
import { TIMEOUT_KILL_CONFIRM_MS, TIMEOUT_KILL_ESCALATION_MS } from "./timeout-budget.ts";
import { abandonWorktreeRun, handOverWorktreeRun, limitWorktreeRunEnd } from "./worktree-run-end.ts";

export type ShutdownSubagentsOptions = {
	escalationMs?: number;
	/** How long the parent exit waits for worktree children to be proven stopped and captured. */
	worktreeCaptureBudgetMs?: number;
};

/**
 * The parent exit's budget for worktree children: the watcher's kill
 * escalation and its confirmation deadline, plus time for the capture itself.
 */
const WORKTREE_CAPTURE_BUDGET_MS = TIMEOUT_KILL_ESCALATION_MS + TIMEOUT_KILL_CONFIRM_MS + 4000;

/**
 * Let the run ends of worktree children capture within the budget (plan
 * decision 9, parent exit). No capture starts after the deadline. A run that
 * has not started capturing by then, or has no watcher, is given up: nothing
 * is captured, the record says `stopping`, and the claim is released, so the
 * leftover sweep can take it; a capture in flight is waited for, because a
 * claim is never released underneath it. A child left running by
 * `parent-close-policy: continue` keeps running and is handed over to the
 * sweep: its claim is released, and its watcher captures nothing later.
 */
async function settleWorktreeRuns(
	runs: RunningSubagent[],
	continued: RunningSubagent[],
	budgetMs: number,
): Promise<void> {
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

	// In parallel: a capture in flight that one run waits for must not hold up giving up the others.
	const givenUp = await Promise.allSettled(runs.map((run) => abandonWorktreeRun(run, reason)));

	givenUp.forEach((outcome, index) => {
		if (outcome.status === "fulfilled") return;

		const { reason: error } = outcome;

		failures.push(`${runs[index]?.worktree?.recordsFolder}: ${error instanceof Error ? error.message : String(error)}`);
	});

	// The parent is exiting: no session is left to deliver this to, so it goes to the console.
	if (failures.length > 0)
		console.warn(`[pi-subagents] giving up child worktrees at parent exit failed: ${failures.join("; ")}`);
}

export interface ShutdownRuntime {
	runningSubagents: Map<string, RunningSubagent>;
	completedSubagentResults: Map<string, CompletedSubagentResult>;
	parentCloseEscalationMs: number;
	updateWidget(): void;
	closeRunningSurface(running: RunningSubagent): Promise<void>;
}

/**
 * Let the verified fan-outs go at a parent `/reload`, as a real exit does:
 * their detached supervisor owns them, and the reloaded session adopts them
 * again from their run folders. Every other child stays as it is.
 */
export function releaseVerifiedRunsForReload(runningSubagents: Map<string, RunningSubagent>): void {
	for (const agent of runningSubagents.values()) {
		if (!agent.verifiedRunDir) continue;

		clearSubagentShutdownTimer(agent);
		agent.allowSteerDelivery = false;
		agent.resultOwner = undefined;
		agent.deliveryState = "detached";
		runningSubagents.delete(agent.id);
	}
}

export function terminateBackgroundChildProcess(running: RunningSubagent, signal: NodeJS.Signals): void {
	if (!running.childProcess?.pid) return;

	try {
		process.kill(-running.childProcess.pid, signal);
	} catch {
		running.childProcess.kill(signal);
	}
}

function abortBackgroundSubagent(running: RunningSubagent, escalationMs: number): void {
	if (running.abortController) {
		running.abortController.abort();

		return;
	}

	terminateBackgroundChildProcess(running, "SIGTERM");

	if (!running.childProcess?.pid) return;
	clearSubagentShutdownTimer(running);
	running.shutdownTimer = setTimeout(() => {
		running.shutdownTimer = undefined;
		terminateBackgroundChildProcess(running, "SIGKILL");
	}, escalationMs);
	running.shutdownTimer.unref?.();
}

async function terminateInteractiveSubagent(running: RunningSubagent, runtime: ShutdownRuntime): Promise<void> {
	running.abortController?.abort();

	try {
		await runtime.closeRunningSurface(running);
	} catch (error) {
		running.stopUnprovenReason = `closing its pane at parent exit failed: ${error instanceof Error ? error.message : String(error)}`;
	}
}

export async function shutdownSubagentsForParentExitWithRuntime(
	runtime: ShutdownRuntime,
	options: ShutdownSubagentsOptions = {},
): Promise<
	Array<{
		id: string;
		policy: ParentClosePolicy;
		action: ParentShutdownAction;
	}>
> {
	const escalationMs = options.escalationMs ?? runtime.parentCloseEscalationMs;
	const worktreeRuns: RunningSubagent[] = [];
	const continuedWorktreeRuns: RunningSubagent[] = [];

	const actions: Array<{
		id: string;
		policy: ParentClosePolicy;
		action: ParentShutdownAction;
	}> = [];

	for (const agent of runtime.runningSubagents.values()) {
		clearSubagentShutdownTimer(agent);
		agent.allowSteerDelivery = false;
		agent.resultOwner = undefined;
		agent.deliveryState = "detached";

		if (agent.parentClosePolicy === "continue") {
			if (agent.worktree) continuedWorktreeRuns.push(agent);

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
			await terminateInteractiveSubagent(agent, runtime);
		} else {
			abortBackgroundSubagent(agent, escalationMs);
		}
	}

	runtime.runningSubagents.clear();
	runtime.completedSubagentResults.clear();
	runtime.updateWidget();

	if (worktreeRuns.length > 0 || continuedWorktreeRuns.length > 0) {
		await settleWorktreeRuns(
			worktreeRuns,
			continuedWorktreeRuns,
			options.worktreeCaptureBudgetMs ?? WORKTREE_CAPTURE_BUDGET_MS,
		);
	}

	return actions;
}
