import { randomUUID } from "node:crypto";
import {
	getTaskBudgetSidecarPath,
	readTaskBudgetSidecar,
	removeTaskBudgetSidecar,
	type TaskBudget,
	writeTaskBudgetSidecar,
} from "../session/task-budget-sidecar.ts";

export const OBSERVATION_TASK_BYTES = 32 * 1024;

export const ATTENTION_ALERTS_PER_TASK = 8;

export const UNCHANGED_CALLS_TO_STOP = 3;

interface SeenOutput {
	fingerprint: string;
	since: number;
}

interface ObservationLedger {
	sessionFile: string | undefined;
	task: TaskBudget;
	seen: Map<string, SeenOutput>;
	unchangedThisTurn: Map<string, number>;
}

declare global {
	var piSubagentsObservationLedgerV2: ObservationLedger | undefined;
}

function newTask() {
	return { taskId: randomUUID(), observationBytes: 0, attentionAlerts: 0 } satisfies TaskBudget;
}

const ledger = (globalThis.piSubagentsObservationLedgerV2 ??= {
	sessionFile: undefined,
	task: newTask(),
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

	ledger.task = {
		taskId: "unreadable",
		observationBytes: OBSERVATION_TASK_BYTES,
		attentionAlerts: ATTENTION_ALERTS_PER_TASK,
	};

	throw new Error(
		`Cannot restore the observation budget from ${getTaskBudgetSidecarPath(sessionFile)}: ${read.reason}. ` +
			"Observation returns roster lines only, and no needs-attention alert is sent, until the next task.",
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
}

export function remainingObservationBytes() {
	return Math.max(0, OBSERVATION_TASK_BYTES - ledger.task.observationBytes);
}

export function chargeObservationBytes(bytes: number) {
	ledger.task = { ...ledger.task, observationBytes: ledger.task.observationBytes + bytes };
	persistTask();
}

export function remainingAttentionAlerts() {
	return Math.max(0, ATTENTION_ALERTS_PER_TASK - ledger.task.attentionAlerts);
}

export function chargeAttentionAlert() {
	ledger.task = { ...ledger.task, attentionAlerts: ledger.task.attentionAlerts + 1 };
	persistTask();

	return ledger.task.attentionAlerts;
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
