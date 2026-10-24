import type { RunningChildWorktree } from "../types.ts";
import { type WorktreeLifecycleState, writeRecord } from "../worktree/record.ts";

declare global {
	/**
	 * The last record write of each worktree child, so writes land in the order
	 * they were asked for. Kept across module evaluations like
	 * `piSubagentsOutstandingWorkV1`, so the order holds across a parent `/reload`.
	 */
	var piSubagentsWorktreeRecordWritesV1: WeakMap<RunningChildWorktree, Promise<void>> | undefined;
}

const recordWrites = (globalThis.piSubagentsWorktreeRecordWritesV1 ??= new WeakMap());

/**
 * Write the record with `state` (and a new last capture commit when given),
 * keeping the in-memory copy current. Writes of one child are serialized: the
 * `running` mark of a watch that just started can never land after the run
 * end's `stopped`. The caller holds the claim.
 */
export function setWorktreeState(
	worktree: RunningChildWorktree,
	state: WorktreeLifecycleState,
	lastCaptureCommit?: string | null,
): Promise<void> {
	const write = async () => {
		const record = {
			...worktree.record,
			state,
			lastCaptureCommit: lastCaptureCommit === undefined ? worktree.record.lastCaptureCommit : lastCaptureCommit,
		};

		await writeRecord(worktree.recordsFolder, record);
		worktree.record = record;
	};

	// An earlier write's failure belongs to its own caller; this write still runs.
	const next = (recordWrites.get(worktree) ?? Promise.resolve()).then(write, write);

	recordWrites.set(worktree, next);

	return next;
}

/**
 * Settle once every record write asked for so far has landed or failed, so a
 * claim released next never lets a write land under another holder. Each
 * failure belongs to the caller that asked for that write.
 */
export async function recordWritesSettled(worktree: RunningChildWorktree): Promise<void> {
	await Promise.allSettled([recordWrites.get(worktree)]);
}
