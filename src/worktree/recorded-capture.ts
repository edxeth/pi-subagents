import { captureWorktree, type CaptureOutcome } from "./capture.ts";
import { GitError, runGit } from "./git.ts";
import { type WorktreeRecord, writeRecord } from "./record.ts";

/**
 * Capture of a recorded child and the record update that follows it, shared
 * by the leftover sweep and the LLM-as-a-Verifier supervisor. The caller
 * holds the child's claim and has proven the child stopped. No Pi imports:
 * the detached verifier supervisor loads this module.
 */

/** The commit `refs/heads/<branch>` points at, or undefined when the branch does not exist. */
export async function readBranchTip(commonDir: string, branch: string): Promise<string | undefined> {
	const args = ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`];
	const outcome = await runGit(commonDir, args);

	if (outcome.status === 0) return outcome.stdout.trim();

	// Exit 1 without output is `rev-parse --verify --quiet`'s answer for a missing ref.
	if (outcome.status === 1) return undefined;

	throw new GitError(
		`git ${args.join(" ")} failed (exit ${outcome.status}) in ${commonDir}: ${outcome.stderr.trim()}`,
		commonDir,
		args,
		outcome.status,
		outcome.stderr,
	);
}

export interface RecordedCaptureInput {
	commonDir: string;
	/** The child's records folder. */
	folder: string;
	record: WorktreeRecord;
	/** Set for an LLM-as-a-Verifier attempt (see `CaptureInput.attempt`). */
	attempt?: { runId: string; index: number };
	/** Capture onto the branch but keep the folder (see `CaptureInput.keepFolder`). */
	keepFolder?: boolean;
}

/**
 * Capture a recorded child proven stopped and record what the capture did to
 * its branch: `captured` with the new last capture after a removal, `captured`
 * after a rescue (the child branch did not move), and the new last capture of
 * a kept folder whose branch moved.
 */
export async function captureRecordedWorktree(input: RecordedCaptureInput): Promise<CaptureOutcome> {
	const { commonDir, folder, record } = input;
	// The compare-and-swap expects the branch where the stopped child left it: a child may commit on its branch,
	// which moves the tip past `lastCaptureCommit`. That field stays the handoff checkpoint only.
	// An absent branch still allows the rescue path of a child that left it; capture refuses the rest.
	const tipBefore = await readBranchTip(commonDir, record.branch);

	const outcome = await captureWorktree({
		worktreePath: record.worktreePath,
		branch: record.branch,
		expectedTip: tipBefore ?? null,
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
		// The child branch did not move, so its last capture stays what it was.
		await writeRecord(folder, { ...record, state: "captured" });

		return outcome;
	}

	// A kept capture may still have moved the child branch; the next compare-and-swap must start from its new tip.
	const tipAfter = await readBranchTip(commonDir, record.branch);

	if (outcome.captureCommit !== null && tipAfter === outcome.captureCommit && tipAfter !== tipBefore) {
		await writeRecord(folder, { ...record, lastCaptureCommit: outcome.captureCommit });
	}

	return outcome;
}
