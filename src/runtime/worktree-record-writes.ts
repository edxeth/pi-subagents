import type { RunningChildWorktree } from "../types.ts";
import { type WorktreeLifecycleState, writeRecord } from "../worktree/record.ts";

declare global {
	var piSubagentsWorktreeRecordWritesV1: WeakMap<RunningChildWorktree, Promise<void>> | undefined;
}

const recordWrites = (globalThis.piSubagentsWorktreeRecordWritesV1 ??= new WeakMap());

export function setWorktreeState(
	worktree: RunningChildWorktree,
	state: WorktreeLifecycleState,
	lastCaptureCommit?: string | null,
) {
	const write = async () => {
		const record = {
			...worktree.record,
			state,
			lastCaptureCommit: lastCaptureCommit === undefined ? worktree.record.lastCaptureCommit : lastCaptureCommit,
		};

		await (worktree.writeRecord ?? writeRecord)(worktree.recordsFolder, record);
		worktree.record = record;
	};

	const next = (recordWrites.get(worktree) ?? Promise.resolve()).then(write, write);

	recordWrites.set(worktree, next);

	return next;
}

export async function recordWritesSettled(worktree: RunningChildWorktree) {
	await Promise.allSettled([recordWrites.get(worktree)]);
}
