/** Observation output an observer may receive per task; after that, only roster lines. */
export const OBSERVATION_TASK_BYTES = 32 * 1024;

/** The unchanged status of one target, counted within one turn, that ends the turn. */
export const UNCHANGED_CALLS_TO_STOP = 3;

interface SeenOutput {
	fingerprint: string;
	since: number;
}

/**
 * What one observer spent and saw. The task scope (bytes, last seen outputs)
 * runs from the human's prompt to the next; the turn scope (unchanged counts)
 * from one agent run to the next.
 */
interface ObservationLedger {
	taskBytes: number;
	seen: Map<string, SeenOutput>;
	unchangedThisTurn: Map<string, number>;
}

declare global {
	/** Kept across `/reload`, which must not reset a task's budget. */
	var piSubagentsObservationLedgerV1: ObservationLedger | undefined;
}

const ledger = (globalThis.piSubagentsObservationLedgerV1 ??= {
	taskBytes: 0,
	seen: new Map(),
	unchangedThisTurn: new Map(),
});

/** A new task: the budget and the record of what was seen start over. */
export function startObservationTask(): void {
	ledger.taskBytes = 0;
	ledger.seen.clear();
	ledger.unchangedThisTurn.clear();
}

/** A new turn: unchanged calls are counted again from zero. */
export function startObservationTurn(): void {
	ledger.unchangedThisTurn.clear();
}

/** Bytes of observation output still allowed in this task. */
export function remainingObservationBytes(): number {
	return Math.max(0, OBSERVATION_TASK_BYTES - ledger.taskBytes);
}

export function chargeObservationBytes(bytes: number): void {
	ledger.taskBytes += bytes;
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
