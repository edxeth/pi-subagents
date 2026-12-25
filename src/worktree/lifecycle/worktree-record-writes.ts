import type { Claim } from "../claim.ts";
import { type WorktreeLifecycleState, type WorktreeRecord, writeRecord } from "../record.ts";

export interface RunningChildWorktree {
	claim: Claim;
	record: WorktreeRecord;
	recordsFolder: string;
	commonDir: string;
	writeRecord?: (folder: string, record: WorktreeRecord) => Promise<void>;
}

declare global {
	var piSubagentsWorktreeRecordWritesV1: WeakMap<RunningChildWorktree, Promise<void>> | undefined;
}

const recordWrites = (globalThis.piSubagentsWorktreeRecordWritesV1 ??= new WeakMap());

export function setWorktreeState(
	worktree: RunningChildWorktree,
	state: WorktreeLifecycleState,
	lastCaptureCommit?: string,
) {
	const write = async () => {
		const record = {
			...worktree.record,
			state,
			lastCaptureCommit: lastCaptureCommit ?? worktree.record.lastCaptureCommit,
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
