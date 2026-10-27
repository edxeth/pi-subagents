import { randomUUID } from "node:crypto";
import { emptyMessageSpend, type MessageBudgetSpend } from "../session/message-budget-record.ts";
import {
	getTaskBudgetSidecarPath,
	readTaskBudgetSidecar,
	removeTaskBudgetSidecar,
	type TaskBudget,
	writeTaskBudgetSidecar,
} from "../session/task-budget-sidecar.ts";
import { exhaustedMessageSpend } from "./message-limits.ts";

/** Observation output an observer may receive per task; after that, only roster lines. */
export const OBSERVATION_TASK_BYTES = 32 * 1024;

/** Needs-attention alerts an observer may receive per task. */
export const ATTENTION_ALERTS_PER_TASK = 8;

/** The unchanged status of one target, counted within one turn, that ends the turn. */
export const UNCHANGED_CALLS_TO_STOP = 3;

interface SeenOutput {
	fingerprint: string;
	since: number;
}

/**
 * What one observer spent and saw. The task scope runs from new task input (a
 * launch, a resume with a new task, the human's prompt) to the next; the turn
 * scope (unchanged counts) from one agent run to the next.
 *
 * The task's identity and spent bytes are also written to the observer's
 * `<session file>.task-budget`, so a new process for the same session without
 * new input (a resume without a task) continues the task. A session without a
 * session file keeps them in memory only. The last seen outputs and the turn's
 * unchanged counts stay in memory: a new process sees every view afresh.
 *
 * The same task record holds what the session spent as a message receiver
 * (`message-budgets.ts`): one record per session, so the observer and the
 * receiver of one process never overwrite each other's counts. `task-scope.ts`
 * is the only runtime caller of the restore and start functions below: it picks the
 * session file and decides when a task starts.
 */
interface ObservationLedger {
	/** Where the task budget is persisted; undefined for a session without a session file. */
	sessionFile: string | undefined;
	task: TaskBudget;
	seen: Map<string, SeenOutput>;
	unchangedThisTurn: Map<string, number>;
}

declare global {
	/** Kept across `/reload`, which must not reset a task's budget. */
	var piSubagentsObservationLedgerV2: ObservationLedger | undefined;
}

function newTask(): TaskBudget {
	return { taskId: randomUUID(), observationBytes: 0, messages: emptyMessageSpend(), attentionAlerts: 0 };
}

const ledger = (globalThis.piSubagentsObservationLedgerV2 ??= {
	sessionFile: undefined,
	task: newTask(),
	seen: new Map(),
	unchangedThisTurn: new Map(),
});

function persistTask(): void {
	if (ledger.sessionFile !== undefined) writeTaskBudgetSidecar(ledger.sessionFile, ledger.task);
}

/**
 * A session starts in this process (startup, reload, or a switch): continue the
 * task its budget file records. No file means no task was recorded for it yet.
 * A session without a session file keeps the in-memory task.
 *
 * An unreadable file fails closed: the budget counts as spent until the next
 * task, and the thrown error names the file and why, for the operator.
 */
export function restoreObservationTask(sessionFile: string | undefined): void {
	ledger.sessionFile = sessionFile;

	if (sessionFile === undefined) return;
	const read = readTaskBudgetSidecar(sessionFile);

	if (read.kind === "ok") {
		ledger.task = read.budget;

		return;
	}

	if (read.kind === "missing") {
		ledger.task = newTask();

		return;
	}

	ledger.task = {
		taskId: "unreadable",
		observationBytes: OBSERVATION_TASK_BYTES,
		messages: exhaustedMessageSpend(),
		attentionAlerts: ATTENTION_ALERTS_PER_TASK,
	};

	throw new Error(
		`Cannot restore the observation budget from ${getTaskBudgetSidecarPath(sessionFile)}: ${read.reason}. ` +
			"Observation returns roster lines only, messages to this session are dropped, and no needs-attention alert is sent, until the next task.",
	);
}

/**
 * New task input: a new task identity, and the budget and the record of what
 * was seen start over. The old budget file is removed rather than rewritten
 * (a missing file restores as a fresh task), so a session that never spends
 * anything, such as a top-level session that launches no subagent, gets no file.
 */
export function startObservationTask(sessionFile: string | undefined): void {
	ledger.sessionFile = sessionFile;
	ledger.task = newTask();
	ledger.seen.clear();
	ledger.unchangedThisTurn.clear();

	if (sessionFile !== undefined) removeTaskBudgetSidecar(sessionFile);
}

/** A new turn: unchanged calls are counted again from zero. */
export function startObservationTurn(): void {
	ledger.unchangedThisTurn.clear();
}

/** Bytes of observation output still allowed in this task. */
export function remainingObservationBytes(): number {
	return Math.max(0, OBSERVATION_TASK_BYTES - ledger.task.observationBytes);
}

export function chargeObservationBytes(bytes: number): void {
	ledger.task = { ...ledger.task, observationBytes: ledger.task.observationBytes + bytes };
	persistTask();
}

/** What this session spent as a message receiver in the task. */
export function taskMessageSpend(): MessageBudgetSpend {
	return ledger.task.messages;
}

/** Replace the task's message spend and persist it before the letter it pays for is shown. */
export function recordTaskMessageSpend(messages: MessageBudgetSpend): void {
	ledger.task = { ...ledger.task, messages };
	persistTask();
}

/** Needs-attention alerts still allowed in this task. */
export function remainingAttentionAlerts(): number {
	return Math.max(0, ATTENTION_ALERTS_PER_TASK - ledger.task.attentionAlerts);
}

/** Count one alert, persisted before it is sent; returns the alerts used in this task, this one included. */
export function chargeAttentionAlert(): number {
	ledger.task = { ...ledger.task, attentionAlerts: ledger.task.attentionAlerts + 1 };
	persistTask();

	return ledger.task.attentionAlerts;
}

/**
 * Record an output for a target. When it equals the last one this observer saw
 * for that target, returns when that output was first seen and how many
 * unchanged calls in a row this turn has made for the target, this one included.
 */
export function noteObservedOutput(
	target: string,
	fingerprint: string,
	now: number,
): { unchangedSince: number; unchangedCalls: number } | undefined {
	const seen = ledger.seen.get(target);

	if (seen?.fingerprint !== fingerprint) {
		ledger.seen.set(target, { fingerprint, since: now });
		// A change is progress: polling counts only calls that saw nothing new.
		ledger.unchangedThisTurn.delete(target);

		return undefined;
	}

	const unchangedCalls = (ledger.unchangedThisTurn.get(target) ?? 0) + 1;
	ledger.unchangedThisTurn.set(target, unchangedCalls);

	return { unchangedSince: seen.since, unchangedCalls };
}
