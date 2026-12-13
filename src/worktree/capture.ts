import { existsSync } from "node:fs";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { git, GitError, runGit, splitNul } from "./git.ts";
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
import { recordsFolder } from "./record.ts";
import { snapshotCheckout } from "./snapshot.ts";
import {
	describeLostRegistration,
	findFilledGitlinkFolders,
	findLostRegistration,
	findNestedGitEntries,
	removeEmptyRepositoryFolder,
} from "./unregistered-worktree.ts";

export interface CaptureInput {
	worktreePath: string;
	branch: string;
	expectedTip: string | null;
	agent: string;
	childId: string;
	commonDir: string;
	attempt?: { runId: string; index: number; branch: string };
	keepFolder?: boolean;
	hooks?: CaptureHooks;
}

export interface CaptureHooks {
	afterIndexUpdate?: () => Promise<void>;
}

export type CaptureOutcome =
	| { kind: "removed"; captureCommit: string; changed: boolean }
	// WARNING: with captureCommit null, nothing changed and changed means nothing; never read it as "no changes".
	| { kind: "kept"; captureCommit: string | null; changed: boolean; reason: string }
	| { kind: "rescued"; rescueBranch: string; rescueCommit: string; reason: string };

const LOCK_REASON = "pi-subagents";

async function headBranchRef(topLevel: string) {
	const args = ["symbolic-ref", "-q", "HEAD"];
	const outcome = await runGit(topLevel, args);

	if (outcome.status === 0) return outcome.stdout.trim();

	const quietSymbolicRefFoundDetachedHead = outcome.status === 1;

	if (quietSymbolicRefFoundDetachedHead) return undefined;

	throw new GitError(
		`git ${args.join(" ")} failed (exit ${outcome.status}) in ${topLevel}: ${outcome.stderr.trim()}`,
		topLevel,
		args,
		outcome.status,
		outcome.stderr,
	);
}

async function isSparseCheckout(topLevel: string) {
	const outcome = await runGit(topLevel, ["config", "--type=bool", "--get", "core.sparseCheckout"]);

	return outcome.status === 0 && outcome.stdout.trim() === "true";
}

async function storeAtRescueBranch(topLevel: string, input: CaptureInput, commit: string) {
	for (let n = 1; ; n += 1) {
		const name = input.attempt
			? `${input.attempt.branch}-rescue-${n}`
			: rescueBranchName(input.agent, input.childId, n);

		// oxlint-disable-next-line no-await-in-loop -- each name is tried only when the previous one is taken
		const existing = await runGit(topLevel, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);

		if (existing.status === 0) continue;

		const refusedIfItAppearedMeanwhile = "";

		// oxlint-disable-next-line no-await-in-loop
		await git(topLevel, ["update-ref", `refs/heads/${name}`, commit, refusedIfItAppearedMeanwhile]);

		return name;
	}
}

async function findUnsavedContent(checkout: Checkout, captureTree: string) {
	const { topLevel } = checkout;
	const fresh = await snapshotCheckout(checkout, { message: "pi-subagents capture check" });

	if (fresh.tree !== captureTree) {
		return `the worktree ${topLevel} changed after the capture: a fresh snapshot has tree ${fresh.tree}, the capture has tree ${captureTree}`;
	}

	const status = await git(topLevel, [
		"status",
		"--porcelain",
		"--untracked-files=all",
		"--ignore-submodules=none",
		"-z",
	]);

	if (status !== "") {
		return `git status in ${topLevel} shows entries the capture did not save: ${splitNul(status).join("; ")}`;
	}

	const nested = await findNestedGitEntries(topLevel);

	if (nested.length > 0) {
		return `the worktree ${topLevel} holds repositories that the child branch cannot save and removal would delete: ${nested.join(", ")}`;
	}

	const filled = await findFilledGitlinkFolders(topLevel, topLevel, captureTree);

	if (filled.length > 0) {
		return `the worktree ${topLevel} has content in gitlink folders, which Git does not see and removal would delete: ${filled.join(", ")}`;
	}

	return undefined;
}

async function removeThroughGit(checkout: Checkout) {
	const { topLevel, commonDir } = checkout;
	const adminDir = (await git(topLevel, ["rev-parse", "--absolute-git-dir"])).trim();
	const wasLocked = existsSync(join(adminDir, "locked"));

	if (wasLocked) await git(commonDir, ["worktree", "unlock", topLevel]);

	const removal = await runGit(commonDir, ["worktree", "remove", topLevel]);

	if (removal.status === 0) {
		await removeEmptyRepositoryFolder(topLevel);

		return undefined;
	}

	const refusal = `git worktree remove refused to remove ${topLevel}: ${removal.stderr.trim()}`;
	const lostAdminDir = await findLostRegistration(commonDir, topLevel);

	if (lostAdminDir !== undefined) {
		return `${refusal}; ${describeLostRegistration(topLevel, lostAdminDir)}. A process probably still writes into it (\`lsof +D ${topLevel}\` names it). Stop that process: the leftover sweep at the next Pi start deletes the folder when the child branch holds all of its content`;
	}

	if (!wasLocked) return refusal;

	const relock = await runGit(commonDir, ["worktree", "lock", "--reason", LOCK_REASON, topLevel]);

	return relock.status === 0 ? refusal : `${refusal}; locking it again failed: ${relock.stderr.trim()}`;
}

async function lstatIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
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

export async function captureWorktree(input: CaptureInput) {
	// WARNING: before any Git command: a snapshot, a branch move or a read-tree would change the index a running subagent uses.
	const continued = await readContinuedChildren(recordsFolder(input.commonDir, input.childId));

	if (continued !== undefined) {
		return {
			kind: "kept",
			captureCommit: null,
			changed: false,
			reason: keptForContinuedChildrenReason(input.worktreePath, input.branch, continued),
		} satisfies CaptureOutcome;
	}

	const target = await verifyCaptureTarget(input);

	if (target.kind === "refused") {
		return {
			kind: "kept",
			captureCommit: null,
			changed: false,
			reason: `${target.reason}; nothing was captured and nothing changed`,
		} satisfies CaptureOutcome;
	}

	const { checkout } = target;

	const { topLevel } = checkout;

	if (await isSparseCheckout(topLevel)) {
		return {
			kind: "kept",
			captureCommit: null,
			changed: false,
			reason: `the worktree ${topLevel} has sparse checkout enabled, which a capture does not support; nothing was captured and the folder stays (run \`git sparse-checkout disable\` in it, then capture again)`,
		} satisfies CaptureOutcome;
	}

	const childRef = `refs/heads/${input.branch}`;
	const headRef = await headBranchRef(topLevel);

	const { expectedTip } = input;

	if (headRef === childRef && expectedTip === null) {
		return {
			kind: "kept",
			captureCommit: null,
			changed: false,
			reason: `HEAD of ${topLevel} is on the child branch ${input.branch}, which does not exist; nothing was captured and nothing changed`,
		} satisfies CaptureOutcome;
	}

	const capture = await snapshotCheckout(checkout, { message: "pi-subagents capture" });

	if (headRef !== childRef || expectedTip === null) {
		const rescueBranch = await storeAtRescueBranch(topLevel, input, capture.commit);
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
		return {
			kind: "kept",
			...result,
			reason: `the child branch ${input.branch} is not at the expected commit ${expectedTip}, so it was not moved and the capture ${capture.commit} is only in the folder: ${moved.stderr.trim()}`,
		} satisfies CaptureOutcome;
	}

	let unsaved: string | undefined;

	// WARNING: the branch has moved, so every later failure must become a kept outcome with the new tip, or the caller's next compare-and-swap fails forever.
	try {
		await git(topLevel, ["read-tree", capture.commit]);
		await input.hooks?.afterIndexUpdate?.();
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
