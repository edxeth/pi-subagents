import { existsSync, type Dirent, type Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { isAbsolute, join, normalize, sep } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { git, GitError, runGit, splitNul } from "./git.ts";
import {
	type Checkout,
	childBranchName,
	describeCheckout,
	listRepositoryCheckouts,
	realpathOfNearestExisting,
	rescueBranchName,
	vfAttemptBranchName,
} from "./paths.ts";
import { snapshotCheckout } from "./snapshot.ts";

/**
 * Capture of a stopped child's work and removal of its worktree. The caller
 * holds the child's claim and has proven the child
 * stopped. The worktree is removed only through `git worktree remove` without
 * its force option and only when every check below shows that the child branch holds
 * all of the folder's non-ignored content; otherwise the folder stays and the
 * outcome says why. This module never deletes anything itself. No Pi imports:
 * the detached verifier supervisor loads it.
 */

export interface CaptureInput {
	/** The child worktree folder. */
	worktreePath: string;
	/** The child branch. */
	branch: string;
	/**
	 * The commit the child branch is expected to be at; the compare-and-swap guard. Null means the branch does
	 * not exist: only the rescue path of a child that left its branch is allowed, and an on-branch capture is refused.
	 */
	expectedTip: string | null;
	agent: string;
	childId: string;
	/** The Git common dir of the repository whose records folder names this child; the worktree must belong to it. */
	commonDir: string;
	/**
	 * Set for an LLM-as-a-Verifier attempt: its child branch is `vfAttemptBranchName(runId, index)` and its
	 * rescue branches are `<that branch>-rescue-<n>`, instead of the names built from `agent` and `childId`.
	 */
	attempt?: { runId: string; index: number };
	/**
	 * Capture onto the child branch but keep the folder: a VF attempt whose run is not final yet is captured
	 * when it stops and removed only once the run is final. The outcome is `kept`.
	 */
	keepFolder?: boolean;
	/** Test seam, unset in production: runs where a late write could slip in, so tests can place one without timing. */
	hooks?: CaptureHooks;
}

export interface CaptureHooks {
	/** Runs after the child branch moved and the real index holds the capture tree, before the checks that the branch saved everything. */
	afterIndexUpdate?: () => Promise<void>;
}

export type CaptureOutcome =
	/** The capture is on the child branch and the folder is gone. */
	| { kind: "removed"; captureCommit: string; changed: boolean }
	/**
	 * The folder stays; `reason` says why. The capture is on the child branch unless the branch was not at the
	 * expected tip. `captureCommit` is null when no capture could be made (the target is not the child's own
	 * worktree, or sparse checkout); then `changed` is false and means nothing: no ref, index, or file changed,
	 * and it must not count as "no changes".
	 */
	| { kind: "kept"; captureCommit: string | null; changed: boolean; reason: string }
	/** The child left its branch: the capture is on a rescue branch, no other ref moved, and the folder stays. */
	| { kind: "rescued"; rescueBranch: string; rescueCommit: string; reason: string };

/** The lock reason create.ts gives; restored when Git refuses a removal. */
const LOCK_REASON = "pi-subagents";

/** `ls-tree` mode of a gitlink: a commit of another repository, such as a submodule. */
const GITLINK_MODE = "160000";

/** The full name of the branch HEAD is on, or undefined when HEAD is detached. */
async function headBranchRef(topLevel: string): Promise<string | undefined> {
	const args = ["symbolic-ref", "-q", "HEAD"];
	const outcome = await runGit(topLevel, args);

	if (outcome.status === 0) return outcome.stdout.trim();

	// Exit 1 without output is `symbolic-ref -q`'s answer for a detached HEAD.
	if (outcome.status === 1) return undefined;

	throw new GitError(
		`git ${args.join(" ")} failed (exit ${outcome.status}) in ${topLevel}: ${outcome.stderr.trim()}`,
		topLevel,
		args,
		outcome.status,
		outcome.stderr,
	);
}

async function isSparseCheckout(topLevel: string): Promise<boolean> {
	const outcome = await runGit(topLevel, ["config", "--type=bool", "--get", "core.sparseCheckout"]);

	return outcome.status === 0 && outcome.stdout.trim() === "true";
}

/** Store `commit` at the first rescue branch name that does not exist yet. */
async function storeAtRescueBranch(topLevel: string, input: CaptureInput, commit: string): Promise<string> {
	for (let n = 1; ; n += 1) {
		const name = input.attempt
			? `${vfAttemptBranchName(input.attempt.runId, input.attempt.index)}-rescue-${n}`
			: rescueBranchName(input.agent, input.childId, n);

		// Sequential by nature: each name is tried only when the previous one is taken.
		// oxlint-disable-next-line no-await-in-loop
		const existing = await runGit(topLevel, ["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]);

		if (existing.status === 0) continue;

		// The empty old value makes Git refuse a branch that appeared in the meantime.
		// oxlint-disable-next-line no-await-in-loop
		await git(topLevel, ["update-ref", `refs/heads/${name}`, commit, ""]);

		return name;
	}
}

/** Every `.git` entry below the top level, as paths relative to it; links are not followed. */
async function findNestedGitEntries(topLevel: string): Promise<string[]> {
	const found: string[] = [];
	const folders = [""];

	for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
		// One folder at a time keeps the walk's open handles bounded on huge trees.
		// oxlint-disable-next-line no-await-in-loop
		const entries: Dirent[] = await readdir(join(topLevel, folder), { withFileTypes: true });

		for (const entry of entries) {
			const path = folder === "" ? entry.name : join(folder, entry.name);

			// The top level's own `.git` file links the worktree to its repository.
			if (entry.name === ".git" && folder !== "") found.push(path);
			else if (entry.isDirectory()) folders.push(path);
		}
	}

	return found.toSorted();
}

/** Whether nothing exists at `path` except, at most, an empty folder. */
async function isEmptyOrMissing(path: string): Promise<boolean> {
	try {
		const stats = await lstat(path);

		return stats.isDirectory() && (await readdir(path)).length === 0;
	} catch (error) {
		// A missing component, or one below a file, means nothing is there.
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return true;

		throw error;
	}
}

/** Gitlink paths of `tree` whose folder in the worktree holds anything. */
async function findFilledGitlinkFolders(topLevel: string, tree: string): Promise<string[]> {
	const filled: string[] = [];

	for (const record of splitNul(await git(topLevel, ["ls-tree", "-r", "-z", tree]))) {
		const tab = record.indexOf("\t");
		const mode = record.slice(0, record.indexOf(" "));
		const path = record.slice(tab + 1);

		// Sequential on purpose: gitlinks are few, and the reason lists them in tree order.
		// oxlint-disable-next-line no-await-in-loop
		if (mode === GITLINK_MODE && !(await isEmptyOrMissing(join(topLevel, path)))) filled.push(path);
	}

	return filled;
}

/**
 * The checks that the branch saved everything, run after the capture is on
 * the child branch and the real index holds its tree. Returns why the folder must stay, or undefined when
 * removing it loses nothing but ignored files. Sparse checkout was ruled out
 * before the capture.
 */
async function findUnsavedContent(checkout: Checkout, captureTree: string): Promise<string | undefined> {
	const { topLevel } = checkout;
	// A worktree that still matches the capture gives back HEAD (the capture) and no new commit.
	// A worktree that differs gives a commit that no ref points to; only its tree is compared.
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

	const filled = await findFilledGitlinkFolders(topLevel, captureTree);

	if (filled.length > 0) {
		return `the worktree ${topLevel} has content in gitlink folders, which Git does not see and removal would delete: ${filled.join(", ")}`;
	}

	return undefined;
}

/**
 * Unlock and remove the worktree through Git, without the force option, from the
 * common dir (a folder that outlives the worktree). Returns Git's refusal, or
 * undefined when the folder is gone. After a refusal the lock is restored, so
 * the registration stays protected from `git worktree prune`.
 */
async function removeThroughGit(checkout: Checkout): Promise<string | undefined> {
	const { topLevel, commonDir } = checkout;
	const adminDir = (await git(topLevel, ["rev-parse", "--absolute-git-dir"])).trim();
	// Git records a lock as the file `locked` in the worktree's admin folder.
	const wasLocked = existsSync(join(adminDir, "locked"));

	if (wasLocked) await git(commonDir, ["worktree", "unlock", topLevel]);

	const removal = await runGit(commonDir, ["worktree", "remove", topLevel]);

	if (removal.status === 0) return undefined;

	const refusal = `git worktree remove refused to remove ${topLevel}: ${removal.stderr.trim()}`;

	if (!wasLocked) return refusal;

	const relock = await runGit(commonDir, ["worktree", "lock", "--reason", LOCK_REASON, topLevel]);

	return relock.status === 0 ? refusal : `${refusal}; locking it again failed: ${relock.stderr.trim()}`;
}

async function lstatIfPresent(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

/**
 * Establish that `input.worktreePath` is the child's own worktree before
 * anything changes: the exact top level of a registered linked worktree (not
 * a link, a subfolder, or the main checkout) of the records folder's
 * repository, and `input.branch` is the child branch of its agent and id. A
 * record holds only strings, so a corrupted or foreign one could otherwise
 * point the capture at the parent checkout and overwrite its staged state.
 * Returns the checkout, or why the target is refused.
 */
type CaptureTarget = { kind: "verified"; checkout: Checkout } | { kind: "refused"; reason: string };

function refuse(reason: string): CaptureTarget {
	return { kind: "refused", reason };
}

async function verifyCaptureTarget(input: CaptureInput): Promise<CaptureTarget> {
	const path = input.worktreePath;

	// `lstat("link/")` and `lstat("link/.")` follow the link, so only a normalized spelling is inspected at all.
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
	// Git lists the main checkout first.
	const position = (await Promise.all(listed.map((entry) => realpathOfNearestExisting(entry)))).indexOf(real);

	if (position === 0)
		return refuse(`the recorded worktree ${path} is the main checkout of the repository, never a child worktree`);

	if (position < 0)
		return refuse(`the recorded worktree ${path} is not a registered linked worktree of the repository`);

	const { attempt } = input;

	const childBranch = attempt
		? vfAttemptBranchName(attempt.runId, attempt.index)
		: childBranchName(input.agent, input.childId);

	if (input.branch !== childBranch) {
		const owner = attempt
			? `attempt w${attempt.index} of run ${attempt.runId}`
			: `agent ${input.agent} and child ${input.childId}`;

		return refuse(`the recorded branch ${input.branch} is not the child branch ${childBranch} of ${owner}`);
	}

	return { kind: "verified", checkout };
}

/** Capture a stopped child's work and remove its worktree when that is provably safe. The caller holds the claim and has proven the child stopped. */
export async function captureWorktree(input: CaptureInput): Promise<CaptureOutcome> {
	const target = await verifyCaptureTarget(input);

	if (target.kind === "refused") {
		return {
			kind: "kept",
			captureCommit: null,
			changed: false,
			reason: `${target.reason}; nothing was captured and nothing changed`,
		};
	}

	const { checkout } = target;

	const { topLevel } = checkout;

	// The launch snapshot rules cannot capture a sparse checkout (`snapshotCheckout` refuses it), so
	// nothing is captured and no ref or index changes.
	if (await isSparseCheckout(topLevel)) {
		return {
			kind: "kept",
			captureCommit: null,
			changed: false,
			reason: `the worktree ${topLevel} has sparse checkout enabled, which a capture does not support; nothing was captured and the folder stays (run \`git sparse-checkout disable\` in it, then capture again)`,
		};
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
		};
	}

	const capture = await snapshotCheckout(checkout, { message: "pi-subagents capture" });

	// `expectedTip === null` here means HEAD left the branch: the refusal above caught the on-branch case.
	if (headRef !== childRef || expectedTip === null) {
		const rescueBranch = await storeAtRescueBranch(topLevel, input, capture.commit);
		const where = headRef === undefined ? `detached at ${capture.head}` : `on ${headRef}`;

		return {
			kind: "rescued",
			rescueBranch,
			rescueCommit: capture.commit,
			reason: `HEAD of ${topLevel} is ${where}, not on the child branch ${input.branch}; the capture is on ${rescueBranch} and the folder stays`,
		};
	}

	const expectedTree = (await git(topLevel, ["rev-parse", "--verify", `${expectedTip}^{tree}`])).trim();
	const result = { captureCommit: capture.commit, changed: capture.tree !== expectedTree };
	const moved = await runGit(topLevel, ["update-ref", childRef, capture.commit, expectedTip]);

	if (moved.status !== 0) {
		return {
			kind: "kept",
			...result,
			reason: `the child branch ${input.branch} is not at the expected commit ${expectedTip}, so it was not moved and the capture ${capture.commit} is only in the folder: ${moved.stderr.trim()}`,
		};
	}

	let unsaved: string | undefined;

	// The branch has moved, so every later failure becomes a `kept` outcome: the caller
	// must learn the new tip, or its next compare-and-swap would fail forever.
	try {
		// The capture was built in a private index; point the real one at its tree, without touching files.
		await git(topLevel, ["read-tree", capture.commit]);
		await input.hooks?.afterIndexUpdate?.();
		unsaved = input.keepFolder
			? `the capture ${capture.commit} is on the child branch ${input.branch}, and the folder stays until its run is final`
			: ((await findUnsavedContent(checkout, capture.tree)) ?? (await removeThroughGit(checkout)));
	} catch (error) {
		unsaved = `checking or removing ${topLevel} after the capture failed: ${error instanceof Error ? error.message : String(error)}`;
	}

	return unsaved === undefined ? { kind: "removed", ...result } : { kind: "kept", ...result, reason: unsaved };
}
