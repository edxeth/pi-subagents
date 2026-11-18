import { type CaptureInput, captureWorktree } from "./capture.ts";
import { readBranchTip } from "./git.ts";
import { type WorktreeRecord, writeRecord } from "./record.ts";

export interface RecordedCaptureInput {
	commonDir: string;
	folder: string;
	record: WorktreeRecord;
	attempt?: CaptureInput["attempt"];
	keepFolder?: boolean;
}

export async function captureRecordedWorktree(input: RecordedCaptureInput) {
	const { commonDir, folder, record } = input;
	// WARNING: the compare-and-swap starts where the stopped child left its branch, never from lastCaptureCommit: a child may commit on its branch.
	const tipBefore = await readBranchTip(commonDir, record.branch);

	const outcome = await captureWorktree({
		worktreePath: record.worktreePath,
		branch: record.branch,
		expectedTip: tipBefore,
		agent: record.agent,
		childId: record.childId,
		commonDir,
		attempt: input.attempt,
		keepFolder: input.keepFolder,
	});

	if (outcome.kind === "removed") {
		await writeRecord(folder, { ...record, state: "captured", lastCaptureCommit: outcome.captureCommit });

		return outcome;
	}

	if (outcome.kind === "rescued") {
		await writeRecord(folder, { ...record, state: "captured" });

		return outcome;
	}

	const tipAfter = await readBranchTip(commonDir, record.branch);

	if (outcome.captureCommit !== null && tipAfter === outcome.captureCommit && tipAfter !== tipBefore) {
		await writeRecord(folder, { ...record, lastCaptureCommit: outcome.captureCommit });
	}

	return outcome;
}
