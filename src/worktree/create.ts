import { mkdir, realpath } from "node:fs/promises";
import { dirname } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { readBranchTip, runGit } from "./git.ts";
import { copyWorktreeIncludes } from "./include.ts";
import {
	assertWorktreeRootOutsideCheckouts,
	type Checkout,
	childBranchName,
	childWorktreePath,
	listRegistrations,
	listRepositoryCheckouts,
	protectedRootsOf,
	realpathOfNearestExisting,
	repositoryKey,
} from "./paths.ts";
import { pathExists, recordsFolder } from "./record-files.ts";
import { removeRecord, type WorktreeOwner, type WorktreeRecord, writeRecord } from "./record.ts";
import { addLockedWorktree, removeRegisteredWorktree } from "./worktree-registration.ts";

export interface CreateWorktreeInput {
	checkout: Checkout;
	snapshotCommit: string;
	root: string;
	relativeCwd: string;
	childSessionId: string;
	childId: string;
	agent: string;
	branch?: string;
	owner: WorktreeOwner;
}

export interface CreatedWorktree {
	worktreePath: string;
	branch: string;
	recordsFolder: string;
	record: WorktreeRecord;
	copiedIncludes: string[];
}

interface CreatedParts {
	topLevel: string;
	worktreePaths: string[];
	branch: string;
	recordsFolder: string;
	record: WorktreeRecord;
	recordWritten: boolean;
}

async function findOwnRegistration(parts: CreatedParts) {
	const registered = await listRepositoryCheckouts(parts.topLevel);

	return registered.find((path) => parts.worktreePaths.includes(path));
}

async function removeOwnCheckout(parts: CreatedParts, path: string) {
	const refusal = await removeRegisteredWorktree(parts.topLevel, path);

	if (refusal === undefined) return [];

	if (!parts.recordWritten) {
		await writeRecord(parts.recordsFolder, { ...parts.record, worktreePath: path });
		parts.recordWritten = true;
	}

	return [
		`the worktree ${path} (${refusal.error.message})`,
		`the branch ${parts.branch}`,
		`the record in ${parts.recordsFolder}`,
	];
}

async function removeCreatedParts(parts: CreatedParts) {
	const registration = await findOwnRegistration(parts);

	if (registration !== undefined) {
		const kept = await removeOwnCheckout(parts, registration);

		if (kept.length > 0) return kept;
	}

	const leftovers: string[] = [];

	if ((await readBranchTip(parts.topLevel, parts.branch)) !== null) {
		const outcome = await runGit(parts.topLevel, ["branch", "-D", parts.branch]);

		if (outcome.status !== 0) leftovers.push(`the branch ${parts.branch} (${outcome.stderr.trim()})`);
	}

	if (await pathExists(parts.worktreePaths[0])) leftovers.push(`the folder ${parts.worktreePaths[0]}`);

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
	if (await pathExists(worktreePath)) {
		throw new ChildWorktreeError(
			"worktree-folder-exists",
			`the child worktree folder ${worktreePath} already exists; pi-subagents never reuses or touches a folder it did not create`,
		);
	}

	if ((await readBranchTip(topLevel, branch)) !== null) {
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
	const protectedRoots = await protectedRootsOf(checkout.topLevel, input.root);

	const parts: CreatedParts = {
		topLevel: checkout.topLevel,
		worktreePaths: [folder, realFolder],
		branch,
		recordsFolder: records,
		record: {
			childSessionId: input.childSessionId,
			childId: input.childId,
			agent: input.agent,
			branch,
			snapshotCommit: input.snapshotCommit,
			lastCaptureCommit: null,
			parentRoot: checkout.topLevel,
			relativeCwd: input.relativeCwd,
			worktreePath: folder,
			owner: input.owner,
			state: "launching",
		},
		recordWritten: false,
	};

	try {
		await addLockedWorktree(checkout.topLevel, ["-b", branch, folder, input.snapshotCommit]);
		const worktreePath = await realpath(folder);
		const record: WorktreeRecord = { ...parts.record, worktreePath };
		parts.record = record;

		await writeRecord(records, record);
		parts.recordWritten = true;

		const copiedIncludes = await copyWorktreeIncludes({
			parentRoot: checkout.topLevel,
			worktreePath,
			protectedRoots,
		});

		return { worktreePath, branch, recordsFolder: records, record, copiedIncludes } satisfies CreatedWorktree;
	} catch (error) {
		throw await rollBackFailure(parts, error instanceof Error ? error : new Error(String(error)));
	}
}

export interface RecreateWorktreeInput {
	commonDir: string;
	root: string;
	worktreePath: string;
	branch: string;
	parentRoot: string;
}

export async function removeRecreatedWorktree(commonDir: string, worktreePath: string) {
	const refusal = await removeRegisteredWorktree(commonDir, worktreePath);

	if (refusal === undefined) return;

	throw new ChildWorktreeError(
		"rollback-incomplete",
		`removing the unused child worktree ${worktreePath} failed (${refusal.error.stderr.trim()}), so it stays, locked`,
	);
}

export async function recreateChildWorktree(input: RecreateWorktreeInput) {
	const { commonDir, worktreePath, branch } = input;

	if (await pathExists(worktreePath)) {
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
		const refusal = await removeRegisteredWorktree(commonDir, stale.path);

		if (refusal !== undefined) throw refusal.error;
	}

	const protectedRoots = await protectedRootsOf(commonDir, input.root);

	await mkdir(dirname(worktreePath), { recursive: true });

	try {
		await addLockedWorktree(commonDir, [worktreePath, branch]);

		return await copyWorktreeIncludes({
			parentRoot: input.parentRoot,
			worktreePath,
			protectedRoots,
		});
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		let leftover: string | undefined;

		try {
			if ((await listRegistrations(commonDir)).some((registration) => ownPaths.has(registration.path))) {
				await removeRecreatedWorktree(commonDir, worktreePath);
			} else if (await pathExists(worktreePath)) {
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
