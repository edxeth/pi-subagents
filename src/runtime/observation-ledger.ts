import { randomUUID } from "node:crypto";
import {
	getTaskBudgetSidecarPath,
	readTaskBudgetSidecar,
	removeTaskBudgetSidecar,
	type TaskBudget,
	writeTaskBudgetSidecar,
} from "../session/task-budget-sidecar.ts";

export const OBSERVATION_CALL_BYTES = 50 * 1024;

export const OBSERVATION_RUN_BYTES = 100 * 1024;

export const ATTENTION_ALERTS_PER_TASK = 8;

export const IDLE_ALERTS_PER_TASK = 4;

export const UNCHANGED_CALLS_TO_STOP = 3;

interface SeenOutput {
	fingerprint: string;
	since: number;
}

interface ObservationLedger {
	sessionFile: string | undefined;
	task: TaskBudget;
	runBytes: number;
	seen: Map<string, SeenOutput>;
	unchangedThisTurn: Map<string, number>;
}

declare global {
	var piSubagentsObservationLedgerV4: ObservationLedger | undefined;
}

function newTask() {
	return { taskId: randomUUID(), attentionAlerts: 0, idleAlerts: 0 } satisfies TaskBudget;
}

const ledger = (globalThis.piSubagentsObservationLedgerV4 ??= {
	sessionFile: undefined,
	task: newTask(),
	runBytes: 0,
	seen: new Map(),
	unchangedThisTurn: new Map(),
});

function persistTask() {
	if (ledger.sessionFile !== undefined) writeTaskBudgetSidecar(ledger.sessionFile, ledger.task);
}

export function restoreObservationTask(sessionFile: string | undefined) {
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

	ledger.task = { taskId: "unreadable", attentionAlerts: ATTENTION_ALERTS_PER_TASK, idleAlerts: IDLE_ALERTS_PER_TASK };

	throw new Error(
		`Cannot restore the attention alert count from ${getTaskBudgetSidecarPath(sessionFile)}: ${read.reason}. ` +
			"No needs-attention alert is sent until the next task.",
	);
}

export function startObservationTask(sessionFile: string | undefined) {
	ledger.sessionFile = sessionFile;
	ledger.task = newTask();
	ledger.seen.clear();
	ledger.unchangedThisTurn.clear();

	if (sessionFile !== undefined) removeTaskBudgetSidecar(sessionFile);
}

export function startObservationTurn() {
	ledger.unchangedThisTurn.clear();
	ledger.runBytes = 0;
}

export function remainingObservationBytes() {
	return Math.max(0, Math.min(OBSERVATION_CALL_BYTES, OBSERVATION_RUN_BYTES - ledger.runBytes));
}

export function chargeObservationBytes(bytes: number) {
	ledger.runBytes += bytes;
}

export function remainingAttentionAlerts() {
	return Math.max(0, ATTENTION_ALERTS_PER_TASK - ledger.task.attentionAlerts);
}

export function chargeAttentionAlert() {
	ledger.task = { ...ledger.task, attentionAlerts: ledger.task.attentionAlerts + 1 };
	persistTask();

	return ledger.task.attentionAlerts;
}

export function remainingIdleAlerts() {
	return Math.max(0, IDLE_ALERTS_PER_TASK - ledger.task.idleAlerts);
}

export function chargeIdleAlert() {
	ledger.task = { ...ledger.task, idleAlerts: ledger.task.idleAlerts + 1 };
	persistTask();

	return ledger.task.idleAlerts;
}

export function noteObservedOutput(target: string, fingerprint: string, now: number) {
	const seen = ledger.seen.get(target);

	if (seen?.fingerprint !== fingerprint) {
		ledger.seen.set(target, { fingerprint, since: now });
		ledger.unchangedThisTurn.delete(target);

		return undefined;
	}

	const unchangedCalls = (ledger.unchangedThisTurn.get(target) ?? 0) + 1;
	ledger.unchangedThisTurn.set(target, unchangedCalls);

	return { unchangedSince: seen.since, unchangedCalls } satisfies
		| { unchangedSince: number; unchangedCalls: number }
		| undefined;
}
