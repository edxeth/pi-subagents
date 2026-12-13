import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { readAttemptRunState, type RecordedAttempt } from "../vf/run/run-finality.ts";
import { ChildWorktreeError } from "./errors.ts";
import { isProcessProvenGone, type ProcessIdentity } from "./liveness.ts";
import {
	childWorktreePath,
	describeCheckout,
	realpathOfNearestExisting,
	repositoryKey,
	resolveWorktreeRoot,
} from "./paths.ts";
import { readBranchTip } from "./git.ts";
import { captureRecordedWorktree } from "./recorded-capture.ts";
import { isOwnedRecordsFile, MISSING_ENTRY_SCHEMA, pathExists } from "./record-files.ts";
import {
	acquireClaim,
	type Claim,
	type Claimant,
	readChildIdentity,
	readRecord,
	recordsFolder,
	recordsNamespace,
	type WorktreeOwner,
	type WorktreeRecord,
} from "./record.ts";
import {
	deleteRemovedRecords,
	holdsOnlyClaim,
	removeRecordsFolder,
	type UnfinishedRemoval,
} from "./records-removal.ts";
import { keptForContinuedChildrenReason, readContinuedChildren } from "./keep-marker.ts";
import { findLeftoverTakeover } from "./takeover-marker.ts";
import { findLostRegistration, removeFolderIfEmpty, removeUnregisteredWorktree } from "./unregistered-worktree.ts";

export interface SweepNotice {
	saved: Array<{ childId: string; branch: string; worktreePath: string; outcome: "removed" | "rescued" }>;
	kept: Array<{ childId: string; worktreePath: string; reason: string }>;
	removedUnregistered: Array<{ childId: string; branch: string; worktreePath: string }>;
	unfinishedRemovals: UnfinishedRemoval[];
}

export interface SweepOptions {
	cwd: string;
	claimant: () => Promise<Claimant>;
	isGone?: (identity: ProcessIdentity) => Promise<boolean>;
	env?: NodeJS.ProcessEnv;
}

interface SweepRun {
	commonDir: string;
	env: NodeJS.ProcessEnv;
	claimant: Claimant;
	isGone: (identity: ProcessIdentity) => Promise<boolean>;
	notice: SweepNotice;
}

interface SweptChild {
	childId: string;
	worktreePath: string;
}

const CAPTURED_KEPT_REASON =
	"this child was captured before and its worktree stays: the child had left its child branch, or the folder holds content its branch cannot save; check the folder, then remove it by hand";

async function findCheckout(cwd: string) {
	try {
		return await describeCheckout(cwd);
	} catch (error) {
		if (
			error instanceof ChildWorktreeError &&
			(error.code === "not-a-repository" || error.code === "repository-unreadable")
		) {
			return undefined;
		}

		throw error;
	}
}

async function listChildFolders(namespace: string) {
	let entries: Dirent[];

	try {
		entries = await readdir(namespace, { withFileTypes: true });
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		throw error;
	}

	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.toSorted();
}

async function listEntries(folder: string) {
	try {
		return await readdir(folder);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		throw error;
	}
}

function interruptedLaunchReason(childId: string, folder: string) {
	return `a launch claimed this records folder and stopped before it wrote record.json, so a worktree and branch of child ${childId} may be left: check \`git worktree list\` and \`git branch --list '*/${childId}'\`, remove what you do not need, then delete ${folder}`;
}

function keep(run: SweepRun, child: SweptChild, reason: string) {
	run.notice.kept.push({ childId: child.childId, worktreePath: child.worktreePath, reason });
}

type AttemptRun = { final: false } | { final: true; attempt: RecordedAttempt | undefined; runId: string } | undefined;

async function readAttemptRun(owner: WorktreeOwner, childId: string) {
	if (owner.kind !== "vf-run") return undefined;

	const state = await readAttemptRunState(owner, childId);

	return (state.final ? { ...state, runId: owner.runId } : state) satisfies AttemptRun;
}

async function peekRecord(folder: string) {
	try {
		return await readRecord(folder);
	} catch (error) {
		if (error instanceof ChildWorktreeError && error.code === "malformed-record") return undefined;

		throw error;
	}
}

async function takeClaim(run: SweepRun, folder: string, takeOverStale: boolean) {
	try {
		// WARNING: never create the folder: another sweep may have deleted it after this one listed it.
		return await acquireClaim(folder, run.claimant, {
			createFolder: false,
			takeOverStale,
			isGone: (holder) => run.isGone({ pid: holder.pid, pgid: holder.pgid }),
		});
	} catch (error) {
		if (
			error instanceof ChildWorktreeError &&
			(error.code === "claim-held" || error.code === "records-folder-missing")
		) {
			return undefined;
		}

		throw error;
	}
}

async function findLayoutMismatch(run: SweepRun, record: WorktreeRecord) {
	const path = record.worktreePath;

	if ((await realpathOfNearestExisting(path)) === (await realpathOfNearestExisting(record.parentRoot))) {
		return `the record names its parent checkout ${record.parentRoot} as the child worktree`;
	}

	const roots = knownWorktreeRoots(run.env);
	const realRoots = await Promise.all(roots.map((root) => realpathOfNearestExisting(root)));
	const key = repositoryKey(run.commonDir);

	const expectedIn = (bases: readonly string[]) => bases.map((root) => childWorktreePath(root, key, record.childId));

	const expected = [...new Set(expectedIn([...roots, ...realRoots]))];

	if (!expected.includes(path)) {
		return `the recorded worktree ${path} is not where this session keeps the worktree of child ${record.childId} (${expected.join(" or ")}); if it was launched under another PI_SUBAGENT_WORKTREE_DIR, start Pi with that setting to sweep it`;
	}

	const real = await realpathOfNearestExisting(path);

	if (!expectedIn(realRoots).includes(real)) {
		return `the recorded worktree ${path} resolves to ${real}, outside the worktree root: a folder on its way is a link`;
	}

	return undefined;
}

function knownWorktreeRoots(env: NodeJS.ProcessEnv) {
	const passedRoot = env.PI_SUBAGENT_WORKTREE_ROOT?.trim();

	return [resolveWorktreeRoot(env), ...(passedRoot ? [resolve(passedRoot)] : [])];
}

async function removeEmptyRepositoryFolders(commonDir: string, env: NodeJS.ProcessEnv) {
	const key = repositoryKey(commonDir);

	await Promise.all(knownWorktreeRoots(env).map((root) => removeFolderIfEmpty(join(root, key))));
}

async function captureStoppedChild(
	run: SweepRun,
	child: SweptChild,
	folder: string,
	record: WorktreeRecord,
	attempt: { runId: string; index: number; branch: string } | undefined,
) {
	const outcome = await captureRecordedWorktree({ commonDir: run.commonDir, folder, record, attempt });

	if (outcome.kind === "removed") run.notice.saved.push({ ...child, branch: record.branch, outcome: "removed" });
	else if (outcome.kind === "rescued")
		run.notice.saved.push({ ...child, branch: outcome.rescueBranch, outcome: "rescued" });
	else keep(run, child, outcome.reason);
}

async function sweepClaimedChild(run: SweepRun, child: SweptChild, folder: string) {
	if (await holdsOnlyClaim(folder)) {
		await removeRecordsFolder(folder);

		return true;
	}

	const record = await readRecord(folder);

	child.worktreePath = record.worktreePath;

	if (record.childId !== child.childId) {
		keep(run, child, `the record in ${folder} names child ${record.childId}, not the folder's child ${child.childId}`);

		return false;
	}

	const attemptRun = await readAttemptRun(record.owner, record.childId);

	if (attemptRun?.final === false) return false;

	if (attemptRun?.final && attemptRun.attempt === undefined) {
		keep(run, child, `the record of run ${attemptRun.runId} lists no attempt with child id ${record.childId}`);

		return false;
	}

	if (!(await pathExists(record.worktreePath))) {
		if ((await readBranchTip(run.commonDir, record.branch)) !== null) return false;

		await removeRecordsFolder(folder);

		return true;
	}

	const layoutMismatch = await findLayoutMismatch(run, record);

	if (layoutMismatch !== undefined) {
		keep(run, child, layoutMismatch);

		return false;
	}

	const continued = await readContinuedChildren(folder);

	if (continued !== undefined) {
		keep(run, child, keptForContinuedChildrenReason(record.worktreePath, record.branch, continued));

		return false;
	}

	if (record.state === "captured") {
		keep(run, child, CAPTURED_KEPT_REASON);

		return false;
	}

	const identity = (await readChildIdentity(folder)) ?? attemptRun?.attempt?.identity ?? null;

	if (identity === null) {
		keep(run, child, "no process identity recorded (child.json is missing), so the child cannot be proven stopped");

		return false;
	}

	if (!(await run.isGone(identity))) {
		keep(
			run,
			child,
			`the child may still be running: PID ${identity.pid} or process group ${identity.pgid} is not proven gone`,
		);

		return false;
	}

	const lostAdminDir = await findLostRegistration(run.commonDir, record.worktreePath);

	if (lostAdminDir !== undefined) {
		const removal = await removeUnregisteredWorktree({
			commonDir: run.commonDir,
			worktreePath: record.worktreePath,
			branch: record.branch,
			adminDir: lostAdminDir,
		});

		if (removal.kind === "removed") run.notice.removedUnregistered.push({ ...child, branch: record.branch });
		else keep(run, child, removal.reason);

		return false;
	}

	const attempt = attemptRun?.attempt
		? { runId: attemptRun.runId, index: attemptRun.attempt.index, branch: attemptRun.attempt.branch }
		: undefined;

	await captureStoppedChild(run, child, folder, record, attempt);

	return false;
}

async function releaseAfterFailure(claim: Claim, failure: Error) {
	try {
		await claim.release();

		return failure;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		return new Error(`${failure.message}; releasing the claim of ${claim.folder} failed as well: ${reason}`);
	}
}

async function sweepChild(run: SweepRun, child: SweptChild) {
	const folder = recordsFolder(run.commonDir, child.childId);
	const early = await peekRecord(folder);

	if (early !== undefined) child.worktreePath = early.worktreePath;

	const takeover = await findLeftoverTakeover(folder);

	if (takeover !== undefined) {
		keep(run, child, takeover.message);

		return;
	}

	if (early !== undefined && (await readAttemptRun(early.owner, early.childId))?.final === false) return;

	const entries = await listEntries(folder);

	if (entries === undefined) return;

	// WARNING: a stale claim on a folder without records is a launch that died before writing record.json: it stays as the evidence.
	let claim: Claim | undefined;

	try {
		claim = await takeClaim(run, folder, entries.some(isOwnedRecordsFile));
	} catch (error) {
		if (!(error instanceof ChildWorktreeError && error.code === "claim-stale")) throw error;

		keep(run, child, interruptedLaunchReason(child.childId, folder));

		return;
	}

	if (claim === undefined) return;

	let removed: boolean;

	try {
		removed = await sweepClaimedChild(run, child, folder);
	} catch (error) {
		throw await releaseAfterFailure(claim, error instanceof Error ? error : new Error(String(error)));
	}

	if (!removed) await claim.release();
}

export async function sweepLeftoverWorktrees(options: SweepOptions) {
	const checkout = await findCheckout(options.cwd);

	if (checkout === undefined) return null;

	const notice: SweepNotice = {
		saved: [],
		kept: [],
		removedUnregistered: [],
		unfinishedRemovals: await deleteRemovedRecords(checkout.commonDir),
	};

	const namespace = recordsNamespace(checkout.commonDir);
	const childIds = await listChildFolders(namespace);

	if (childIds === undefined) return notice.unfinishedRemovals.length > 0 ? notice : null;

	if (childIds.length === 0) {
		await removeEmptyRepositoryFolders(checkout.commonDir, options.env ?? process.env);

		return notice;
	}

	const run: SweepRun = {
		commonDir: checkout.commonDir,
		env: options.env ?? process.env,
		claimant: await options.claimant(),
		isGone: options.isGone ?? ((identity) => isProcessProvenGone(identity)),
		notice,
	};

	for (const childId of childIds) {
		const child: SweptChild = { childId, worktreePath: join(namespace, childId) };

		try {
			// oxlint-disable-next-line no-await-in-loop -- one child at a time keeps the Git calls bounded and the notice in name order
			await sweepChild(run, child);
		} catch (error) {
			keep(run, child, error instanceof Error ? error.message : String(error));
		}
	}

	await removeEmptyRepositoryFolders(run.commonDir, run.env);

	return notice;
}

export function formatSweepNotice(notice: SweepNotice) {
	const saved = notice.saved.map((item) =>
		item.outcome === "removed"
			? `Saved leftover child ${item.childId} on branch ${item.branch} and removed its worktree ${item.worktreePath}.`
			: `Saved leftover child ${item.childId} on rescue branch ${item.branch}; it had left its child branch, so its worktree ${item.worktreePath} stays.`,
	);

	const kept = notice.kept.map(
		(item) => `Kept leftover child worktree ${item.worktreePath} (child ${item.childId}): ${item.reason}`,
	);

	const removedUnregistered = notice.removedUnregistered.map(
		(item) =>
			`Removed leftover child worktree ${item.worktreePath} (child ${item.childId}): Git had lost track of it, and branch ${item.branch} holds all of its content except ignored files.`,
	);

	const unfinished = notice.unfinishedRemovals.map(
		(item) =>
			`Could not finish deleting the moved records folder ${item.path}: ${item.reason}; check it, then delete it by hand.`,
	);

	const notices: Array<{ message: string; level: "info" | "warning" }> = [];
	const done = [...saved, ...removedUnregistered];

	if (kept.length + unfinished.length > 0) {
		notices.push({ message: [...kept, ...unfinished].join("\n"), level: "warning" });
	}

	if (done.length > 0) notices.push({ message: done.join("\n"), level: "info" });

	return notices;
}
