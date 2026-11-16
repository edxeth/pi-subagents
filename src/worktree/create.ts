import { lstat, mkdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { Value } from "typebox/value";
import { ChildWorktreeError } from "./errors.ts";
import { git, runGit, splitNul } from "./git.ts";
import { copyWorktreeIncludes } from "./include.ts";
import {
	assertWorktreeRootOutsideCheckouts,
	type Checkout,
	childBranchName,
	childWorktreePath,
	listRepositoryCheckouts,
	realpathOfNearestExisting,
	repositoryKey,
} from "./paths.ts";
import { MISSING_ENTRY_SCHEMA } from "./record-files.ts";
import { recordsFolder, removeRecord, type WorktreeRecord, writeRecord } from "./record.ts";
import { removeEmptyRepositoryFolder } from "./unregistered-worktree.ts";

/**
 * Creation of a child worktree from a launch snapshot: `git worktree add
 * --lock` on a new child branch, `record.json` before
 * the child starts, then the `.worktreeinclude` copies. A failure removes
 * what this call made, never a folder or branch that existed before, and
 * never recursively. No Pi imports: the detached verifier supervisor loads
 * this module.
 */

export interface CreateWorktreeInput {
	/** The parent checkout (from describeCheckout of the child's effective source cwd). */
	checkout: Checkout;
	/** The launch snapshot commit of that checkout. */
	snapshotCommit: string;
	/** The worktree root (resolveWorktreeRoot, or the root a nested child inherited). */
	root: string;
	childId: string;
	agent: string;
	/** The child branch to create. Default: `childBranchName(agent, childId)`; a VF attempt passes `vfAttemptBranchName`. */
	branch?: string;
	/** The record to write before the child starts (state "launching"); create fills in the branch, snapshot commit, and worktree path. */
	record: Omit<WorktreeRecord, "branch" | "snapshotCommit" | "worktreePath" | "lastCaptureCommit" | "state">;
	/** Protected roots for the include-link check. */
	protectedRoots: readonly string[];
}

export interface CreatedWorktree {
	/** Real path of the new worktree's top-level folder. */
	worktreePath: string;
	branch: string;
	recordsFolder: string;
	record: WorktreeRecord;
	/** Relative paths copied for `.worktreeinclude`. */
	copiedIncludes: string[];
}

/** The lock reason of every child worktree; capture.ts restores it when Git refuses a removal. */
const LOCK_REASON = "pi-subagents";

/**
 * The exact names one creation owns. Neither the folder nor the branch existed
 * before the call (checked first), so anything at these names afterwards is
 * the call's own, even when `git worktree add` failed after creating it (a
 * failing post-checkout hook leaves a locked checkout behind).
 */
interface CreatedParts {
	topLevel: string;
	/** The target folder as given to Git, and its real path once the checkout exists. */
	worktreePaths: string[];
	branch: string;
	recordsFolder: string;
	/** The ownership record, written when a refused removal keeps the checkout. */
	record: WorktreeRecord;
	recordWritten: boolean;
}

async function entryExists(path: string): Promise<boolean> {
	try {
		await lstat(path);

		return true;
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return false;

		throw error;
	}
}

async function branchExists(topLevel: string, branch: string): Promise<boolean> {
	const outcome = await runGit(topLevel, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);

	return outcome.status === 0;
}

/** The registered worktree path at one of the call's own names, if Git lists one. */
async function findOwnRegistration(parts: CreatedParts): Promise<string | undefined> {
	const registered = await listRepositoryCheckouts(parts.topLevel);

	return registered.find((path) => parts.worktreePaths.includes(path));
}

/**
 * Remove the call's own checkout: unlock it and `git worktree remove` it
 * without --force, which also drops its registration and nothing else. When
 * Git refuses (untracked or modified files), the checkout is locked again
 * and keeps its branch and an ownership record (state `launching`), so the
 * sweep can find it later; the returned list then names what stays.
 */
async function removeOwnCheckout(parts: CreatedParts, path: string): Promise<string[]> {
	// A failed add may stop before the lock; unlock's own refusal ("not locked") is then expected.
	await runGit(parts.topLevel, ["worktree", "unlock", path]);

	try {
		// Without --force: the child never ran, so the folder holds only Git's checkout and ignored copies.
		await git(parts.topLevel, ["worktree", "remove", path]);
		await removeEmptyRepositoryFolder(path);

		return [];
	} catch (error) {
		const refusal = error instanceof Error ? error.message : String(error);

		await runGit(parts.topLevel, ["worktree", "lock", "--reason", LOCK_REASON, path]);

		if (!parts.recordWritten) {
			await writeRecord(parts.recordsFolder, { ...parts.record, worktreePath: path });
			parts.recordWritten = true;
		}

		return [`the worktree ${path} (${refusal})`, `the branch ${parts.branch}`, `the record in ${parts.recordsFolder}`];
	}
}

/**
 * Remove the parts a creation made, found by their exact names. The returned
 * list names every part that stays.
 */
async function removeCreatedParts(parts: CreatedParts): Promise<string[]> {
	const registration = await findOwnRegistration(parts);

	if (registration !== undefined) {
		const kept = await removeOwnCheckout(parts, registration);

		if (kept.length > 0) return kept;
	}

	const leftovers: string[] = [];

	// The only place pi-subagents deletes a branch. The branch did not exist
	// before this creation (checked first), so it is this call's own, and no
	// child ever ran on it: this runs only when creation fails or when a launch
	// discards the worktree before its child (or VF attempt) started. Every
	// other path keeps branches: a child hands back its branch.
	if (await branchExists(parts.topLevel, parts.branch)) {
		const outcome = await runGit(parts.topLevel, ["branch", "-D", parts.branch]);

		if (outcome.status !== 0) leftovers.push(`the branch ${parts.branch} (${outcome.stderr.trim()})`);
	}

	// An unregistered folder at the target is never deleted: Git did not record it as a checkout.
	if (await entryExists(parts.worktreePaths[0])) leftovers.push(`the folder ${parts.worktreePaths[0]}`);

	if (parts.recordWritten) await removeRecord(parts.recordsFolder);

	return leftovers;
}

/** Rethrow a creation failure: unchanged when everything was removed, else naming what stays. */
async function rollBack(parts: CreatedParts, cause: Error): Promise<never> {
	let leftovers: string[];

	try {
		leftovers = await removeCreatedParts(parts);
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		leftovers = [`an unknown part of ${parts.worktreePaths[0]} (cleanup failed: ${failure})`];
	}

	if (leftovers.length === 0) throw cause;

	throw new ChildWorktreeError(
		"rollback-incomplete",
		`creating the child worktree ${parts.worktreePaths[0]} failed (${cause.message}), and the cleanup left ${leftovers.join("; ")}`,
		{ cause },
	);
}

async function rejectTakenTargets(topLevel: string, worktreePath: string, branch: string): Promise<void> {
	if (await entryExists(worktreePath)) {
		throw new ChildWorktreeError(
			"worktree-folder-exists",
			`the child worktree folder ${worktreePath} already exists; pi-subagents never reuses or touches a folder it did not create`,
		);
	}

	if (await branchExists(topLevel, branch)) {
		throw new ChildWorktreeError(
			"child-branch-exists",
			`the child branch ${branch} already exists in ${topLevel}; pi-subagents never reuses or deletes a branch it did not create`,
		);
	}
}

/**
 * Create a child worktree for one launch. The caller holds the claim on
 * `recordsFolder(checkout.commonDir, childId)`. Fails with
 * `root-inside-checkout`, `worktree-folder-exists`, `child-branch-exists`,
 * the include errors, or a Git error, after removing what it made; with
 * `rollback-incomplete` when that removal left something.
 */
export async function createChildWorktree(input: CreateWorktreeInput): Promise<CreatedWorktree> {
	const { checkout } = input;
	await assertWorktreeRootOutsideCheckouts(input.root, await listRepositoryCheckouts(checkout.topLevel));
	const folder = childWorktreePath(input.root, repositoryKey(checkout.commonDir), input.childId);
	const branch = input.branch ?? childBranchName(input.agent, input.childId);
	const records = recordsFolder(checkout.commonDir, input.childId);
	await rejectTakenTargets(checkout.topLevel, folder, branch);
	await mkdir(dirname(folder), { recursive: true });
	// Git may record the folder in either spelling when the root is reached through a link.
	const realFolder = await realpathOfNearestExisting(folder);

	const parts: CreatedParts = {
		topLevel: checkout.topLevel,
		worktreePaths: [folder, realFolder],
		branch,
		recordsFolder: records,
		record: {
			...input.record,
			branch,
			snapshotCommit: input.snapshotCommit,
			lastCaptureCommit: null,
			worktreePath: folder,
			state: "launching",
		},
		recordWritten: false,
	};

	try {
		await git(checkout.topLevel, [
			"worktree",
			"add",
			"--quiet",
			"--lock",
			"--reason",
			LOCK_REASON,
			"-b",
			branch,
			folder,
			input.snapshotCommit,
		]);
		// The guard and the records compare real paths; the root may be spelled through a link.
		const worktreePath = await realpath(folder);
		const record: WorktreeRecord = { ...parts.record, worktreePath };
		parts.record = record;

		await writeRecord(records, record);
		parts.recordWritten = true;

		const copiedIncludes = await copyWorktreeIncludes({
			parentRoot: checkout.topLevel,
			worktreePath,
			protectedRoots: input.protectedRoots,
		});

		return { worktreePath, branch, recordsFolder: records, record, copiedIncludes };
	} catch (error) {
		return rollBack(parts, error instanceof Error ? error : new Error(String(error)));
	}
}

export interface RecreateWorktreeInput {
	/** Git common dir of the repository; the Git calls run there. */
	commonDir: string;
	/** The stored real path of the child worktree's top-level folder. */
	worktreePath: string;
	/** The existing child branch. */
	branch: string;
	/** Top-level folder of the parent checkout, whose current `.worktreeinclude` files are copied. */
	parentRoot: string;
	/** Protected roots for the include-link check. */
	protectedRoots: readonly string[];
}

/** One entry of `git worktree list --porcelain -z`. */
interface Registration {
	path: string;
	/** `refs/heads/<name>`; undefined for a detached or bare entry. */
	branchRef: string | undefined;
	locked: boolean;
}

/** Every registered worktree, also missing ones, with its branch and lock. */
async function listRegistrations(cwd: string): Promise<Registration[]> {
	const registrations: Registration[] = [];
	let current: Registration | undefined;

	for (const line of splitNul(await git(cwd, ["worktree", "list", "--porcelain", "-z"]))) {
		if (line.startsWith("worktree ")) {
			current = { path: line.slice("worktree ".length), branchRef: undefined, locked: false };
			registrations.push(current);
		} else if (current && line.startsWith("branch ")) {
			current.branchRef = line.slice("branch ".length);
		} else if (current && (line === "locked" || line.startsWith("locked "))) {
			current.locked = true;
		}
	}

	return registrations;
}

/**
 * Remove a worktree that `recreateChildWorktree` made when the resumed child
 * never starts: unlock it and `git worktree remove` it without --force. The
 * child branch stays. When Git refuses, the worktree is locked again and the
 * error names it.
 */
export async function removeRecreatedWorktree(commonDir: string, worktreePath: string): Promise<void> {
	// A failed add may stop before the lock; unlock's own refusal ("not locked") is then expected.
	await runGit(commonDir, ["worktree", "unlock", worktreePath]);

	const outcome = await runGit(commonDir, ["worktree", "remove", worktreePath]);

	if (outcome.status === 0) {
		await removeEmptyRepositoryFolder(worktreePath);

		return;
	}

	await runGit(commonDir, ["worktree", "lock", "--reason", LOCK_REASON, worktreePath]);

	throw new ChildWorktreeError(
		"rollback-incomplete",
		`removing the unused child worktree ${worktreePath} failed (${outcome.stderr.trim()}), so it stays, locked`,
	);
}

/**
 * Recreate a missing child worktree from its existing child branch at its
 * stored path, under the caller's claim. A missing
 * registration at that path (locked or not) is unlocked and removed first;
 * then `git worktree add --lock` checks the branch out, and the
 * `.worktreeinclude` files are copied again from the parent's current files.
 * Returns the copied relative paths. Fails with `worktree-folder-exists`,
 * or `branch-checked-out` when another worktree has the branch checked out,
 * before anything is changed. A failed `worktree add` or include copy
 * removes the new worktree without --force (never the branch); what stays
 * is locked and named in the error.
 */
export async function recreateChildWorktree(input: RecreateWorktreeInput): Promise<string[]> {
	const { commonDir, worktreePath, branch } = input;

	if (await entryExists(worktreePath)) {
		throw new ChildWorktreeError(
			"worktree-folder-exists",
			`the child worktree folder ${worktreePath} already exists, so it is not recreated`,
		);
	}

	// Git may record the folder in either spelling when the root is reached through a link.
	const ownPaths = new Set([worktreePath, await realpathOfNearestExisting(worktreePath)]);
	const registrations = await listRegistrations(commonDir);

	const elsewhere = registrations.find(
		(registration) => registration.branchRef === `refs/heads/${branch}` && !ownPaths.has(registration.path),
	);

	if (elsewhere) {
		throw new ChildWorktreeError(
			"branch-checked-out",
			`the child branch ${branch} is checked out in the worktree ${elsewhere.path}; pi-subagents never forces Git to check a branch out twice, so switch that worktree to another branch first`,
		);
	}

	const stale = registrations.find((registration) => ownPaths.has(registration.path));

	if (stale) {
		// The folder is gone, so the registration holds nothing. Only this path's registration is removed
		// (a lock blocks the removal); a repository-wide prune would also drop other stale worktrees.
		if (stale.locked) await git(commonDir, ["worktree", "unlock", stale.path]);

		await git(commonDir, ["worktree", "remove", stale.path]);
	}

	await mkdir(dirname(worktreePath), { recursive: true });

	try {
		await git(commonDir, ["worktree", "add", "--quiet", "--lock", "--reason", LOCK_REASON, worktreePath, branch]);

		return await copyWorktreeIncludes({
			parentRoot: input.parentRoot,
			worktreePath,
			protectedRoots: input.protectedRoots,
		});
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		let leftover: string | undefined;

		try {
			// A failed add can still leave its checkout (a failing post-checkout hook): remove it when it is registered.
			if ((await listRegistrations(commonDir)).some((registration) => ownPaths.has(registration.path))) {
				await removeRecreatedWorktree(commonDir, worktreePath);
			} else if (await entryExists(worktreePath)) {
				leftover = `the folder ${worktreePath} stays: Git did not register it, so it is never deleted`;
			}
		} catch (cleanup) {
			leftover = cleanup instanceof Error ? cleanup.message : String(cleanup);
		}

		if (leftover !== undefined) {
			throw new ChildWorktreeError("rollback-incomplete", `${cause.message}; ${leftover}`, { cause });
		}

		throw cause;
	}
}

/**
 * Remove a child worktree that `createChildWorktree` made when the launch
 * fails before its child starts: the folder (without --force), its
 * registration, the child branch, and `record.json`. The caller still holds
 * the claim. Fails with `rollback-incomplete` naming what stays. A VF launch
 * calls it for every attempt when the supervisor cannot start, so no attempt
 * ran on the branches it deletes.
 */
export async function discardCreatedWorktree(created: CreatedWorktree): Promise<void> {
	const parts: CreatedParts = {
		topLevel: created.record.parentRoot,
		worktreePaths: [created.worktreePath],
		branch: created.branch,
		recordsFolder: created.recordsFolder,
		record: created.record,
		recordWritten: true,
	};

	const leftovers = await removeCreatedParts(parts);

	if (leftovers.length > 0) {
		throw new ChildWorktreeError(
			"rollback-incomplete",
			`discarding the unused child worktree ${created.worktreePath} left ${leftovers.join("; ")}`,
		);
	}
}
