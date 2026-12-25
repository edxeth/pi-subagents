import { existsSync } from "node:fs";
import { getWorktreeSidecarPath, pendingDelivery, recordCapture, type WorktreeSidecar } from "./worktree-sidecar.ts";
import type { RunningChildWorktree, RunningSubagent, WorktreeRunEndReport } from "../../types.ts";
import { captureWorktree, type CaptureOutcome } from "../capture.ts";
import { git, readBranchTip } from "../git.ts";
import { type Handoff, renderHandoff } from "../handoff.ts";
import { removeRecordsFolder } from "../records-removal.ts";
import { setWorktreeState } from "./worktree-record-writes.ts";

export interface HandBackContext {
	running: RunningSubagent;
	worktree: RunningChildWorktree;
	sidecar: WorktreeSidecar | null;
}

export interface HandedBack {
	report: WorktreeRunEndReport;
	claimEnded: boolean;
}

export function keptFolderNote(worktree: RunningChildWorktree, reason: string) {
	return `The child worktree ${worktree.record.worktreePath} was kept (branch \`${worktree.record.branch}\`): ${reason}`;
}

export function unprovenNote(worktree: RunningChildWorktree, reason: string) {
	return keptFolderNote(
		worktree,
		`nothing was captured, because the child is not proven stopped: ${reason}. Its records stay for the leftover sweep or a resume, which act only once the child is proven stopped.`,
	);
}

export function runEndFailureNote(worktree: RunningChildWorktree, message: string) {
	const { worktreePath, branch } = worktree.record;

	if (existsSync(worktreePath)) return keptFolderNote(worktree, `the run end failed, so the folder stays: ${message}`);

	return `The run end of the child worktree ${worktreePath} failed after the folder was removed: ${message}. The branch \`${branch}\` holds what the capture saved; check it with \`git log\` before you integrate anything.`;
}

async function bookkeep(failures: string[], label: string, action: () => Promise<void> | void) {
	try {
		await action();
	} catch (error) {
		failures.push(`${label} failed: ${error instanceof Error ? error.message : String(error)}.`);
	}
}

function withFailures(text: string, failures: readonly string[]) {
	return failures.length === 0 ? text : `${text}\n\n${failures.join(" ")}`;
}

async function renderRunHandoff(
	context: HandBackContext,
	captureCommit: string,
	rescue: { branch: string; keptFolder: string } | null,
) {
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

		return {
			text: `## Worktree handoff\n\nRendering the handoff failed: ${error instanceof Error ? error.message : String(error)}. The ${holder} holds the capture commit \`${captureCommit}\`; compare it with the launch snapshot \`${record.snapshotCommit}\` before you integrate anything.`,
			hasChanges: true,
			mayDeleteBranch: false,
		} satisfies Handoff;
	}
}

async function recordHandback(
	context: HandBackContext,
	state: "captured" | "stopped",
	commitOnChildBranch: string | undefined,
) {
	const { running, worktree, sidecar } = context;
	const lastCaptureCommit = commitOnChildBranch ?? sidecar?.lastCaptureCommit ?? null;
	const failures: string[] = [];

	await bookkeep(failures, `Writing the record in ${worktree.recordsFolder} as ${state}`, () =>
		setWorktreeState(worktree, state, commitOnChildBranch),
	);
	await bookkeep(
		failures,
		`Recording the capture in the worktree sidecar ${getWorktreeSidecarPath(running.sessionFile)}`,
		() => recordCapture(running, sidecar, lastCaptureCommit),
	);

	return { failures, lastCaptureCommit };
}

function report(context: HandBackContext, note: string, handoff: Handoff, lastCaptureCommit: string | null) {
	const result: WorktreeRunEndReport = { note };
	const delivery = handoff.hasChanges ? pendingDelivery(context.running, lastCaptureCommit) : undefined;

	if (delivery) result.changesDelivery = delivery;

	return result;
}

async function deleteUnhandedBranch(worktree: RunningChildWorktree) {
	const { branch } = worktree.record;
	const reason = "No handoff with changes was ever delivered for this child";

	try {
		await git(worktree.commonDir, ["branch", "-D", branch]);
	} catch (error) {
		return {
			text: `${reason}, but deleting its branch \`${branch}\` failed: ${error instanceof Error ? error.message : String(error)}. The branch and the records stay.`,
			claimEnded: false,
		};
	}

	try {
		await removeRecordsFolder(worktree.recordsFolder);
	} catch (error) {
		return {
			text: `${reason}, so its worktree and its branch \`${branch}\` were removed, but removing its records ${worktree.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}.`,
			claimEnded: false,
		};
	}

	return {
		text: `${reason}, so its worktree, its branch \`${branch}\`, and its records were removed.`,
		claimEnded: true,
	};
}

async function handBackRemoved(context: HandBackContext, captureCommit: string) {
	const { worktree } = context;
	const { branch, worktreePath } = worktree.record;
	const handoff = await renderRunHandoff(context, captureCommit, null);
	const { failures, lastCaptureCommit } = await recordHandback(context, "captured", captureCommit);

	if (failures.length > 0) {
		const kept = handoff.mayDeleteBranch
			? ` Because of that nothing more was deleted, so the branch \`${branch}\` and the records were kept (${worktree.recordsFolder}).`
			: "";

		const note = withFailures(handoff.text, [
			...failures,
			`The capture itself is complete: the worktree folder ${worktreePath} was removed, and the branch \`${branch}\` holds the capture commit \`${captureCommit}\`.${kept}`,
		]);

		return { report: report(context, note, handoff, lastCaptureCommit), claimEnded: false } satisfies HandedBack;
	}

	if (!handoff.mayDeleteBranch) {
		return {
			report: report(context, handoff.text, handoff, lastCaptureCommit),
			claimEnded: false,
		} satisfies HandedBack;
	}

	const { text, claimEnded } = await deleteUnhandedBranch(worktree);

	return {
		report: report(context, `${handoff.text}\n\n${text}`, handoff, lastCaptureCommit),
		claimEnded,
	} satisfies HandedBack;
}

async function handBackRescued(context: HandBackContext, outcome: Extract<CaptureOutcome, { kind: "rescued" }>) {
	const rescue = { branch: outcome.rescueBranch, keptFolder: context.worktree.record.worktreePath };
	const handoff = await renderRunHandoff(context, outcome.rescueCommit, rescue);
	const { failures, lastCaptureCommit } = await recordHandback(context, "captured", undefined);

	return report(context, withFailures(handoff.text, failures), handoff, lastCaptureCommit);
}

async function handBackKept(context: HandBackContext, outcome: Extract<CaptureOutcome, { kind: "kept" }>) {
	const { worktree } = context;
	const { captureCommit } = outcome;

	const notLanded = {
		note: keptFolderNote(worktree, `the capture did not reach the child branch: ${outcome.reason}`),
	} satisfies WorktreeRunEndReport;

	if (captureCommit === null) return notLanded;

	let tipAfter: string | null;

	try {
		tipAfter = await readBranchTip(worktree.commonDir, worktree.record.branch);
	} catch (error) {
		return {
			note: keptFolderNote(
				worktree,
				`${outcome.reason}; the capture commit \`${captureCommit}\` may be on the child branch, but reading the branch failed: ${error instanceof Error ? error.message : String(error)}`,
			),
		} satisfies WorktreeRunEndReport;
	}

	if (tipAfter !== captureCommit) return notLanded;

	const handoff = await renderRunHandoff(context, captureCommit, null);
	const { failures, lastCaptureCommit } = await recordHandback(context, "stopped", captureCommit);
	const note = withFailures(`${handoff.text}\n\n${keptFolderNote(worktree, outcome.reason)}`, failures);

	return report(context, note, handoff, lastCaptureCommit);
}

export async function captureAndHandBack(context: HandBackContext) {
	const { worktree } = context;

	await setWorktreeState(worktree, "stopped");

	const { record } = worktree;

	const outcome = await captureWorktree({
		worktreePath: record.worktreePath,
		branch: record.branch,
		// WARNING: start from the tip, never from lastCaptureCommit: a child may commit on its branch.
		expectedTip: await readBranchTip(worktree.commonDir, record.branch),
		agent: record.agent,
		childId: record.childId,
		commonDir: worktree.commonDir,
	});

	if (outcome.kind === "removed") return handBackRemoved(context, outcome.captureCommit);

	return {
		report: await (outcome.kind === "rescued" ? handBackRescued(context, outcome) : handBackKept(context, outcome)),
		claimEnded: false,
	} satisfies HandedBack;
}
