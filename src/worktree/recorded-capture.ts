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

	const outcome = await captureWorktree({
		worktreePath: record.worktreePath,
		branch: record.branch,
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

	const { captureCommit, changed } = outcome;

	if (captureCommit !== null && changed && (await readBranchTip(commonDir, record.branch)) === captureCommit) {
		await writeRecord(folder, { ...record, lastCaptureCommit: captureCommit });
	}

	return outcome;
}
