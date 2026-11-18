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

export interface CreateWorktreeInput {
	checkout: Checkout;
	snapshotCommit: string;
	root: string;
	childId: string;
	agent: string;
	branch?: string;
	record: Omit<WorktreeRecord, "branch" | "snapshotCommit" | "worktreePath" | "lastCaptureCommit" | "state">;
	protectedRoots: readonly string[];
}

export interface CreatedWorktree {
	worktreePath: string;
	branch: string;
	recordsFolder: string;
	record: WorktreeRecord;
	copiedIncludes: string[];
}

const LOCK_REASON = "pi-subagents";

interface CreatedParts {
	topLevel: string;
	worktreePaths: string[];
	branch: string;
	recordsFolder: string;
	record: WorktreeRecord;
	recordWritten: boolean;
}

async function entryExists(path: string) {
	try {
		await lstat(path);

		return true;
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return false;

		throw error;
	}
}

async function branchExists(topLevel: string, branch: string) {
	const outcome = await runGit(topLevel, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]);

	return outcome.status === 0;
}

async function findOwnRegistration(parts: CreatedParts) {
	const registered = await listRepositoryCheckouts(parts.topLevel);

	return registered.find((path) => parts.worktreePaths.includes(path));
}

async function removeOwnCheckout(parts: CreatedParts, path: string) {
	await runGit(parts.topLevel, ["worktree", "unlock", path]);

	try {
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

async function removeCreatedParts(parts: CreatedParts) {
	const registration = await findOwnRegistration(parts);

	if (registration !== undefined) {
		const kept = await removeOwnCheckout(parts, registration);

		if (kept.length > 0) return kept;
	}

	const leftovers: string[] = [];

	if (await branchExists(parts.topLevel, parts.branch)) {
		const outcome = await runGit(parts.topLevel, ["branch", "-D", parts.branch]);

		if (outcome.status !== 0) leftovers.push(`the branch ${parts.branch} (${outcome.stderr.trim()})`);
	}

	if (await entryExists(parts.worktreePaths[0])) leftovers.push(`the folder ${parts.worktreePaths[0]}`);

	if (parts.recordWritten) await removeRecord(parts.recordsFolder);

	return leftovers;
}

async function rollBackFailure(parts: CreatedParts, cause: Error) {
	let leftovers: string[];

	try {
		leftovers = await removeCreatedParts(parts);
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		leftovers = [`an unknown part of ${parts.worktreePaths[0]} (cleanup failed: ${failure})`];
	}

	if (leftovers.length === 0) return cause;

	return new ChildWorktreeError(
		"rollback-incomplete",
		`creating the child worktree ${parts.worktreePaths[0]} failed (${cause.message}), and the cleanup left ${leftovers.join("; ")}`,
		{ cause },
	);
}

async function rejectTakenTargets(topLevel: string, worktreePath: string, branch: string) {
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

export async function createChildWorktree(input: CreateWorktreeInput) {
	const { checkout } = input;
	await assertWorktreeRootOutsideCheckouts(input.root, await listRepositoryCheckouts(checkout.topLevel));
	const folder = childWorktreePath(input.root, repositoryKey(checkout.commonDir), input.childId);
	const branch = input.branch ?? childBranchName(input.agent, input.childId);
	const records = recordsFolder(checkout.commonDir, input.childId);
	await rejectTakenTargets(checkout.topLevel, folder, branch);
	await mkdir(dirname(folder), { recursive: true });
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

		return { worktreePath, branch, recordsFolder: records, record, copiedIncludes } satisfies CreatedWorktree;
	} catch (error) {
		throw await rollBackFailure(parts, error instanceof Error ? error : new Error(String(error)));
	}
}

export interface RecreateWorktreeInput {
	commonDir: string;
	worktreePath: string;
	branch: string;
	parentRoot: string;
	protectedRoots: readonly string[];
}

interface Registration {
	path: string;
	branchRef: string | undefined;
	locked: boolean;
}

async function listRegistrations(cwd: string) {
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

export async function removeRecreatedWorktree(commonDir: string, worktreePath: string) {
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

export async function recreateChildWorktree(input: RecreateWorktreeInput) {
	const { commonDir, worktreePath, branch } = input;

	if (await entryExists(worktreePath)) {
		throw new ChildWorktreeError(
			"worktree-folder-exists",
			`the child worktree folder ${worktreePath} already exists, so it is not recreated`,
		);
	}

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

export async function discardCreatedWorktree(created: CreatedWorktree) {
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
