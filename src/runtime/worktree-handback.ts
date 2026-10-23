import { existsSync } from "node:fs";
import { getWorktreeSidecarPath, type WorktreeSidecar, writeWorktreeSidecar } from "../session/worktree-sidecar.ts";
import type { RunningChildWorktree, RunningSubagent, WorktreeRunEndReport } from "../types.ts";
import { captureWorktree, type CaptureHooks, type CaptureOutcome } from "../worktree/capture.ts";
import { git, readBranchTip } from "../worktree/git.ts";
import { type Handoff, renderHandoff } from "../worktree/handoff.ts";
import { removeRecordsFolder } from "../worktree/record.ts";
import { setWorktreeState } from "./worktree-record-writes.ts";

/**
 * The capture of a worktree child proven stopped, and the report the parent
 * reads about it (plan decisions 4, 6, 9). Once the capture outcome is known
 * it is never lost: a later failure of the bookkeeping (the record, the
 * worktree sidecar, a deletion) is reported next to the handoff, says what
 * actually happened to the folder and the branch, and keeps any further
 * deletion from running.
 */

export interface HandBackContext {
	running: RunningSubagent;
	worktree: RunningChildWorktree;
	/** The sidecar before this capture; null on a first run and for a child without a session file. */
	sidecar: WorktreeSidecar | null;
	/** Set once the records folder, and with it the claim, is gone. */
	claimEnded: boolean;
}

export function keptFolderNote(worktree: RunningChildWorktree, reason: string): string {
	return `The child worktree ${worktree.record.worktreePath} was kept (branch \`${worktree.record.branch}\`): ${reason}`;
}

export function unprovenNote(worktree: RunningChildWorktree, reason: string): string {
	return keptFolderNote(
		worktree,
		`nothing was captured, because the child is not proven stopped: ${reason}. Its records stay for the leftover sweep or a resume, which act only once the child is proven stopped.`,
	);
}

/** A run end that failed before its capture outcome was known: say what is actually there. */
export function runEndFailureNote(worktree: RunningChildWorktree, message: string): string {
	const { worktreePath, branch } = worktree.record;

	if (existsSync(worktreePath)) return keptFolderNote(worktree, `the run end failed, so the folder stays: ${message}`);

	return `The run end of the child worktree ${worktreePath} failed after the folder was removed: ${message}. The branch \`${branch}\` holds what the capture saved; check it with \`git log\` before you integrate anything.`;
}

/** Run one bookkeeping step after the capture; a failure is collected for the report. */
async function bookkeep(failures: string[], label: string, action: () => Promise<void> | void): Promise<void> {
	try {
		await action();
	} catch (error) {
		failures.push(`${label} failed: ${error instanceof Error ? error.message : String(error)}.`);
	}
}

function withFailures(text: string, failures: readonly string[]): string {
	return failures.length === 0 ? text : `${text}\n\n${failures.join(" ")}`;
}

async function renderRunHandoff(
	context: HandBackContext,
	captureCommit: string,
	rescue: { branch: string; keptFolder: string } | null,
): Promise<Handoff> {
	const { record } = context.worktree;

	try {
		return await renderHandoff({
			parentRoot: record.parentRoot,
			branch: record.branch,
			snapshotCommit: record.snapshotCommit,
			captureCommit,
			previousCaptureCommit: context.sidecar?.lastCaptureCommit ?? null,
			rescue,
			priorHandoffWithChanges: context.sidecar?.handoffWithChangesDelivered ?? false,
		});
	} catch (error) {
		const holder = rescue ? `rescue branch \`${rescue.branch}\`` : `child branch \`${record.branch}\``;

		// Without the ranges nothing tells whether the run changed anything, so it counts as changed and the branch stays.
		return {
			text: `## Worktree handoff\n\nRendering the handoff failed: ${error instanceof Error ? error.message : String(error)}. The ${holder} holds the capture commit \`${captureCommit}\`; compare it with the launch snapshot \`${record.snapshotCommit}\` before you integrate anything.`,
			hasChanges: true,
			mayDeleteBranch: false,
		};
	}
}

/** Record this capture in the sidecar; whether a handoff with changes was delivered changes only on delivery. */
function updateSidecar(context: HandBackContext, lastCaptureCommit: string | null): void {
	if (context.running.noSession) return;

	writeWorktreeSidecar(context.running.sessionFile, {
		lastCaptureCommit,
		handoffWithChangesDelivered: context.sidecar?.handoffWithChangesDelivered ?? false,
	});
}

function sidecarLabel(context: HandBackContext): string {
	return `Recording the capture in the worktree sidecar ${getWorktreeSidecarPath(context.running.sessionFile)}`;
}

/** The report of a capture; one that hands back changes records its delivery once the parent received it. */
function report(context: HandBackContext, note: string, handoff: Handoff, lastCaptureCommit: string | null) {
	const { running } = context;
	const result: WorktreeRunEndReport = { note };

	if (handoff.hasChanges && !running.noSession)
		result.changesDelivery = { sessionFile: running.sessionFile, lastCaptureCommit };

	return result;
}

/** Delete the branch and the records of a child that never handed back changes; its folder is already gone. */
async function deleteUnhandedBranch(context: HandBackContext): Promise<string> {
	const { worktree } = context;
	const { branch } = worktree.record;
	const reason = "No handoff with changes was ever delivered for this child";

	try {
		await git(worktree.commonDir, ["branch", "-D", branch]);
	} catch (error) {
		return `${reason}, but deleting its branch \`${branch}\` failed: ${error instanceof Error ? error.message : String(error)}. The branch and the records stay.`;
	}

	try {
		await removeRecordsFolder(worktree.recordsFolder);
	} catch (error) {
		return `${reason}, so its worktree and its branch \`${branch}\` were removed, but removing its records ${worktree.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}.`;
	}

	context.claimEnded = true;

	return `${reason}, so its worktree, its branch \`${branch}\`, and its records were removed.`;
}

/** A capture on the child branch whose folder is gone: deliver the handoff, and delete what holds nothing to integrate. */
async function handBackRemoved(context: HandBackContext, captureCommit: string): Promise<WorktreeRunEndReport> {
	const { worktree } = context;
	const { branch, worktreePath } = worktree.record;
	const handoff = await renderRunHandoff(context, captureCommit, null);
	const failures: string[] = [];

	await bookkeep(failures, `Writing the record in ${worktree.recordsFolder} as captured`, () =>
		setWorktreeState(worktree, "captured", captureCommit),
	);
	await bookkeep(failures, sidecarLabel(context), () => updateSidecar(context, captureCommit));

	if (failures.length > 0) {
		const kept = handoff.mayDeleteBranch
			? ` Because of that nothing more was deleted, so the branch \`${branch}\` and the records were kept (${worktree.recordsFolder}).`
			: "";

		const note = withFailures(handoff.text, [
			...failures,
			`The capture itself is complete: the worktree folder ${worktreePath} was removed, and the branch \`${branch}\` holds the capture commit \`${captureCommit}\`.${kept}`,
		]);

		return report(context, note, handoff, captureCommit);
	}

	const note = handoff.mayDeleteBranch ? `${handoff.text}\n\n${await deleteUnhandedBranch(context)}` : handoff.text;

	return report(context, note, handoff, captureCommit);
}

/** The child left its branch: the capture is on a rescue branch and the folder stays (decision 9). */
async function handBackRescued(
	context: HandBackContext,
	outcome: Extract<CaptureOutcome, { kind: "rescued" }>,
): Promise<WorktreeRunEndReport> {
	const { worktree } = context;
	const rescue = { branch: outcome.rescueBranch, keptFolder: worktree.record.worktreePath };
	const handoff = await renderRunHandoff(context, outcome.rescueCommit, rescue);
	// The child branch did not move, so its last capture stays what it was.
	const lastCaptureCommit = context.sidecar?.lastCaptureCommit ?? null;
	const failures: string[] = [];

	await bookkeep(failures, `Writing the record in ${worktree.recordsFolder} as captured`, () =>
		setWorktreeState(worktree, "captured"),
	);
	await bookkeep(failures, sidecarLabel(context), () => updateSidecar(context, lastCaptureCommit));

	return report(context, withFailures(handoff.text, failures), handoff, lastCaptureCommit);
}

/** The folder stays; the capture is on the child branch unless the branch was not at the expected tip. */
async function handBackKept(
	context: HandBackContext,
	outcome: Extract<CaptureOutcome, { kind: "kept" }>,
): Promise<WorktreeRunEndReport> {
	const { worktree } = context;
	const { captureCommit } = outcome;

	if (captureCommit === null) {
		return { note: keptFolderNote(worktree, `the capture did not reach the child branch: ${outcome.reason}`) };
	}

	let tipAfter: string | null;

	try {
		tipAfter = await readBranchTip(worktree.commonDir, worktree.record.branch);
	} catch (error) {
		return {
			note: keptFolderNote(
				worktree,
				`${outcome.reason}; the capture commit \`${captureCommit}\` may be on the child branch, but reading the branch failed: ${error instanceof Error ? error.message : String(error)}`,
			),
		};
	}

	if (tipAfter !== captureCommit) {
		return { note: keptFolderNote(worktree, `the capture did not reach the child branch: ${outcome.reason}`) };
	}

	const handoff = await renderRunHandoff(context, captureCommit, null);
	const failures: string[] = [];

	await bookkeep(failures, `Writing the record in ${worktree.recordsFolder} as stopped`, () =>
		setWorktreeState(worktree, "stopped", captureCommit),
	);
	await bookkeep(failures, sidecarLabel(context), () => updateSidecar(context, captureCommit));

	const note = withFailures(`${handoff.text}\n\n${keptFolderNote(worktree, outcome.reason)}`, failures);

	return report(context, note, handoff, captureCommit);
}

/** Capture a child proven stopped, under the claim, and turn the outcome into the report for the parent. */
export async function captureAndHandBack(
	context: HandBackContext,
	hooks: CaptureHooks | undefined,
): Promise<WorktreeRunEndReport> {
	const { worktree } = context;

	await setWorktreeState(worktree, "stopped");

	const { record } = worktree;
	// The compare-and-swap expects the branch where the stopped child left it; a child may commit on its branch.
	const tipBefore = await readBranchTip(worktree.commonDir, record.branch);

	const outcome = await captureWorktree({
		worktreePath: record.worktreePath,
		branch: record.branch,
		expectedTip: tipBefore,
		agent: record.agent,
		childId: record.childId,
		commonDir: worktree.commonDir,
		hooks,
	});

	if (outcome.kind === "removed") return handBackRemoved(context, outcome.captureCommit);

	if (outcome.kind === "rescued") return handBackRescued(context, outcome);

	return handBackKept(context, outcome);
}
