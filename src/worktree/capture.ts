import { realpath } from "node:fs/promises";
import { isAbsolute, normalize, sep } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { git, gitFailure, readBranchTip, readStatus, runGit, splitNul } from "./git.ts";
import {
	type Checkout,
	childBranchName,
	describeCheckout,
	listRepositoryCheckouts,
	realpathOfNearestExisting,
	isVfAttemptBranchOf,
	rescueBranchName,
} from "./paths.ts";
import { keptForContinuedChildrenReason, readContinuedChildren } from "./keep-marker.ts";
import { lstatIfPresent, recordsFolder } from "./record-files.ts";
import { isSparseCheckout, snapshotCheckout } from "./snapshot.ts";
import { describeLostRegistration, findLostRegistration } from "./unregistered-worktree.ts";
import { findContentGitCannotSave, type UnsavableContent } from "./unsaved-content.ts";
import { removeRegisteredWorktree } from "./worktree-registration.ts";

export interface CaptureInput {
	worktreePath: string;
	branch: string;
	agent: string;
	childId: string;
	commonDir: string;
	attempt?: { runId: string; index: number; branch: string };
	keepFolder?: boolean;
}

export type CaptureOutcome =
	| { kind: "removed"; captureCommit: string; changed: boolean }
	| { kind: "kept"; captureCommit: string; changed: boolean; reason: string }
	// WARNING: without a captureCommit the child branch holds no capture, and changed never means "no changes".
	| { kind: "kept"; captureCommit: null; changed: false; reason: string }
	| { kind: "rescued"; rescueBranch: string; rescueCommit: string; reason: string };

async function headBranchRef(topLevel: string) {
	const args = ["symbolic-ref", "-q", "HEAD"];
	const outcome = await runGit(topLevel, args);

	if (outcome.status === 0) return outcome.stdout.trim();

	const quietSymbolicRefFoundDetachedHead = outcome.status === 1;

	if (quietSymbolicRefFoundDetachedHead) return undefined;

	throw gitFailure(topLevel, args, outcome);
}

async function storeAtRescueBranch(topLevel: string, childBranch: string, commit: string) {
	for (let n = 1; ; n += 1) {
		const name = rescueBranchName(childBranch, n);

		// oxlint-disable-next-line no-await-in-loop -- each name is tried only when the previous one is taken
		if ((await readBranchTip(topLevel, name)) !== null) continue;

		const refusedIfItAppearedMeanwhile = "";

		// oxlint-disable-next-line no-await-in-loop
		await git(topLevel, ["update-ref", `refs/heads/${name}`, commit, refusedIfItAppearedMeanwhile]);

		return name;
	}
}

const UNSAVABLE_CONTENT_REASONS: Record<UnsavableContent, string> = {
	"nested-repositories": "holds repositories that the child branch cannot save and removal would delete",
	"filled-gitlink-folders": "has content in gitlink folders, which Git does not see and removal would delete",
};

async function findUnsavedContent(checkout: Checkout, captureTree: string) {
	const { topLevel } = checkout;
	const fresh = await snapshotCheckout(checkout, { message: "pi-subagents capture check" });

	if (fresh.tree !== captureTree) {
		return `the worktree ${topLevel} changed after the capture: a fresh snapshot has tree ${fresh.tree}, the capture has tree ${captureTree}`;
	}

	const status = await readStatus(topLevel);

	if (status !== "") {
		return `git status in ${topLevel} shows entries the capture did not save: ${splitNul(status).join("; ")}`;
	}

	const unsavable = await findContentGitCannotSave({ gitCwd: topLevel, folder: topLevel, tree: captureTree });

	return (
		unsavable && `the worktree ${topLevel} ${UNSAVABLE_CONTENT_REASONS[unsavable.kind]}: ${unsavable.paths.join(", ")}`
	);
}

async function removeThroughGit(checkout: Checkout) {
	const { topLevel, commonDir } = checkout;
	const refused = await removeRegisteredWorktree(commonDir, topLevel);

	if (refused === undefined) return undefined;

	const refusal = `git worktree remove refused to remove ${topLevel}: ${refused.error.stderr.trim()}`;
	const lostAdminDir = await findLostRegistration(commonDir, topLevel);

	if (lostAdminDir !== undefined) {
		return `${refusal}; ${describeLostRegistration(topLevel, lostAdminDir)}. A process probably still writes into it (\`lsof +D ${topLevel}\` names it). Stop that process: the leftover sweep at the next Pi start deletes the folder when the child branch holds all of its content`;
	}

	return refused.relockFailure === undefined
		? refusal
		: `${refusal}; locking it again failed: ${refused.relockFailure}`;
}

type CaptureTarget = { kind: "verified"; checkout: Checkout } | { kind: "refused"; reason: string };

function refuse(reason: string) {
	return { kind: "refused", reason } satisfies CaptureTarget;
}

async function verifyCaptureTarget(input: CaptureInput) {
	const path = input.worktreePath;

	// WARNING: lstat("link/") and lstat("link/.") follow the link, so only a normalized spelling may be inspected.
	if (!isAbsolute(path) || normalize(path) !== path || (path.endsWith(sep) && path !== sep)) {
		return refuse(
			`the recorded worktree ${JSON.stringify(path)} is not a normalized absolute path (no trailing separator, dot segment, or repeated separator)`,
		);
	}

	const stats = await lstatIfPresent(path);

	if (stats === undefined) return refuse(`the recorded worktree ${path} does not exist`);

	if (stats.isSymbolicLink())
		return refuse(`the recorded worktree ${path} is a symbolic link, not the worktree folder itself`);

	let checkout: Checkout;

	try {
		checkout = await describeCheckout(path);
	} catch (error) {
		if (error instanceof ChildWorktreeError) return refuse(error.message);

		throw error;
	}

	const real = await realpath(path);

	if (checkout.topLevel !== real) {
		return refuse(
			`the recorded worktree ${path} is not the top level of a checkout: it lies inside ${checkout.topLevel}`,
		);
	}

	const expectedCommonDir = await realpath(input.commonDir);

	if (checkout.commonDir !== expectedCommonDir) {
		return refuse(
			`the recorded worktree ${path} belongs to another repository (Git common dir ${checkout.commonDir}, expected ${expectedCommonDir})`,
		);
	}

	const listed = await listRepositoryCheckouts(expectedCommonDir);

	const positionAfterMainCheckout = (
		await Promise.all(listed.map((entry) => realpathOfNearestExisting(entry)))
	).indexOf(real);

	if (positionAfterMainCheckout === 0)
		return refuse(`the recorded worktree ${path} is the main checkout of the repository, never a child worktree`);

	if (positionAfterMainCheckout < 0)
		return refuse(`the recorded worktree ${path} is not a registered linked worktree of the repository`);

	const { attempt } = input;

	const childBranch = attempt ? attempt.branch : childBranchName(input.agent, input.childId);

	const owner = attempt
		? `attempt w${attempt.index} of run ${attempt.runId}`
		: `agent ${input.agent} and child ${input.childId}`;

	if (attempt && !isVfAttemptBranchOf(attempt.branch, attempt.runId, attempt.index)) {
		return refuse(`the run record names the branch ${attempt.branch}, which is not the child branch of ${owner}`);
	}

	if (input.branch !== childBranch) {
		return refuse(`the recorded branch ${input.branch} is not the child branch ${childBranch} of ${owner}`);
	}

	return { kind: "verified", checkout } satisfies CaptureTarget;
}

function nothingCaptured(reason: string) {
	return { kind: "kept", captureCommit: null, changed: false, reason } satisfies CaptureOutcome;
}

export async function captureWorktree(input: CaptureInput) {
	// WARNING: before any Git command: a snapshot, a branch move or a read-tree would change the index a running subagent uses.
	const continued = await readContinuedChildren(recordsFolder(input.commonDir, input.childId));

	if (continued !== undefined) {
		return nothingCaptured(keptForContinuedChildrenReason(input.worktreePath, input.branch, continued));
	}

	// WARNING: the compare-and-swap starts where the stopped child left its branch, never from a recorded commit: a child may commit on its branch.
	const expectedTip = await readBranchTip(input.commonDir, input.branch);
	const target = await verifyCaptureTarget(input);

	if (target.kind === "refused") return nothingCaptured(`${target.reason}; nothing was captured and nothing changed`);

	const { checkout } = target;

	const { topLevel } = checkout;

	if (await isSparseCheckout(checkout)) {
		return nothingCaptured(
			`the worktree ${topLevel} has sparse checkout enabled, which a capture does not support; nothing was captured and the folder stays (run \`git sparse-checkout disable\` in it, then capture again)`,
		);
	}

	const childRef = `refs/heads/${input.branch}`;
	const headRef = await headBranchRef(topLevel);

	if (headRef === childRef && expectedTip === null) {
		return nothingCaptured(
			`HEAD of ${topLevel} is on the child branch ${input.branch}, which does not exist; nothing was captured and nothing changed`,
		);
	}

	const capture = await snapshotCheckout(checkout, { message: "pi-subagents capture" });

	if (headRef !== childRef || expectedTip === null) {
		const rescueBranch = await storeAtRescueBranch(topLevel, input.branch, capture.commit);
		const where = headRef === undefined ? `detached at ${capture.head}` : `on ${headRef}`;

		return {
			kind: "rescued",
			rescueBranch,
			rescueCommit: capture.commit,
			reason: `HEAD of ${topLevel} is ${where}, not on the child branch ${input.branch}; the capture is on ${rescueBranch} and the folder stays`,
		} satisfies CaptureOutcome;
	}

	const expectedTree = (await git(topLevel, ["rev-parse", "--verify", `${expectedTip}^{tree}`])).trim();
	const result = { captureCommit: capture.commit, changed: capture.tree !== expectedTree };
	const moved = await runGit(topLevel, ["update-ref", childRef, capture.commit, expectedTip]);

	if (moved.status !== 0) {
		const reason = `the child branch ${input.branch} is not at the expected commit ${expectedTip}, so it was not moved and the capture ${capture.commit} is only in the folder: ${moved.stderr.trim()}`;
		const branchHoldsCapture = (await readBranchTip(topLevel, input.branch)) === capture.commit;

		return branchHoldsCapture
			? ({ kind: "kept", ...result, reason } satisfies CaptureOutcome)
			: nothingCaptured(reason);
	}

	let unsaved: string | undefined;

	// WARNING: the branch has moved, so every later failure must become a kept outcome with the new tip, or the caller's next compare-and-swap fails forever.
	try {
		await git(topLevel, ["read-tree", capture.commit]);
		unsaved = input.keepFolder
			? `the capture ${capture.commit} is on the child branch ${input.branch}, and the folder stays until its run is final`
			: ((await findUnsavedContent(checkout, capture.tree)) ?? (await removeThroughGit(checkout)));
	} catch (error) {
		unsaved = `checking or removing ${topLevel} after the capture failed: ${error instanceof Error ? error.message : String(error)}`;
	}

	return (
		unsaved === undefined ? { kind: "removed", ...result } : { kind: "kept", ...result, reason: unsaved }
	) satisfies CaptureOutcome;
}
