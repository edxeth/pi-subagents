import type { Dirent } from "node:fs";
import { readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Value } from "typebox/value";
import { readAttemptRunState, type RecordedAttempt } from "../vf/run/run-finality.ts";
import { ChildWorktreeError } from "./errors.ts";
import { isProcessProvenGone, type ProcessIdentity } from "./liveness.ts";
import {
	type Checkout,
	childWorktreePath,
	describeCheckout,
	realpathOfNearestExisting,
	repositoryKey,
	resolveWorktreeRoot,
} from "./paths.ts";
import { readBranchTip } from "./git.ts";
import { captureRecordedWorktree } from "./recorded-capture.ts";
import { MISSING_ENTRY_SCHEMA, pathExists } from "./record-files.ts";
import {
	acquireClaim,
	type Claim,
	type Claimant,
	readChildIdentity,
	readRecord,
	recordsFolder,
	recordsNamespace,
	removeRecordsFolder,
	type WorktreeOwner,
	type WorktreeRecord,
} from "./record.ts";
import { findLeftoverTakeover } from "./takeover-marker.ts";
import { findLostRegistration, removeFolderIfEmpty, removeUnregisteredWorktree } from "./unregistered-worktree.ts";

/**
 * The leftover sweep: when a top-level session starts in a
 * repository, save and remove the child worktrees whose children are proven
 * stopped, and report the rest. It acts on a child only while it holds the
 * child's claim, captures only through `captureWorktree`, deletes a folder
 * itself only when Git lost track of it and its branch holds all of its
 * content (`removeUnregisteredWorktree`), and never deletes a
 * branch: it cannot deliver a handoff, so it never knows whether changes were
 * handed over. Worktrees without records are never touched. An
 * LLM-as-a-Verifier attempt stays while its run record is not final; after
 * that it follows the same rule. No Pi imports: the
 * detached verifier supervisor loads `src/worktree/` (the run-record reader
 * is a Node-and-typebox leaf).
 */

export interface SweepNotice {
	/** Children whose work the sweep saved: on the child branch (folder removed) or on a rescue branch (folder kept). */
	saved: Array<{ childId: string; branch: string; worktreePath: string; outcome: "removed" | "rescued" }>;
	/** Children whose folder stays, with the reason. `worktreePath` is the records folder when no record could be read. */
	kept: Array<{ childId: string; worktreePath: string; reason: string }>;
	/** Records folders deleted because their worktree and child branch were both gone. */
	deletedRecords: string[];
	/** Worktree folders that Git had lost track of, deleted because their child branch holds all of their content. */
	removedUnregistered: Array<{ childId: string; branch: string; worktreePath: string }>;
}

export interface SweepOptions {
	/** A folder in the repository to sweep. */
	cwd: string;
	/** Who takes each child's claim. Called once, and only when the repository has records to sweep. */
	claimant: () => Promise<Claimant>;
	/** Whether a child or a claim holder is proven gone. Default: `isProcessProvenGone`. */
	isGone?: (identity: ProcessIdentity) => Promise<boolean>;
	/** Where the worktree roots a record may use are read from (see `findLayoutMismatch`). Default: `process.env`. */
	env?: NodeJS.ProcessEnv;
}

interface SweepRun {
	commonDir: string;
	env: NodeJS.ProcessEnv;
	claimant: Claimant;
	isGone: (identity: ProcessIdentity) => Promise<boolean>;
	notice: SweepNotice;
}

/** One child as the notice names it; `worktreePath` becomes the recorded worktree once the record is read. */
interface SweptChild {
	childId: string;
	worktreePath: string;
}

const CAPTURED_KEPT_REASON =
	"this child was captured before and its worktree stays: the child had left its child branch, or the folder holds content its branch cannot save; check the folder, then remove it by hand";

/** The checkout that contains `cwd`, or undefined outside a Git repository or in one that Git cannot read. */
async function findCheckout(cwd: string): Promise<Checkout | undefined> {
	try {
		return await describeCheckout(cwd);
	} catch (error) {
		// The sweep cannot act in a repository Git cannot read, so it skips it; a launch there fails and names the reason.
		if (
			error instanceof ChildWorktreeError &&
			(error.code === "not-a-repository" || error.code === "repository-unreadable")
		) {
			return undefined;
		}

		throw error;
	}
}

/** Names of the real folders in the records namespace, in name order; undefined when the namespace does not exist. */
async function listChildFolders(namespace: string): Promise<string[] | undefined> {
	let entries: Dirent[];

	try {
		entries = await readdir(namespace, { withFileTypes: true });
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		throw error;
	}

	// Links and files are not records folders this package wrote; they are left alone.
	return entries
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name)
		.toSorted();
}

function keep(run: SweepRun, child: SweptChild, reason: string): void {
	run.notice.kept.push({ childId: child.childId, worktreePath: child.worktreePath, reason });
}

/** A VF attempt's run, judged from its run record; undefined for a child owned by a session. */
type AttemptRun = { final: false } | { final: true; attempt: RecordedAttempt | undefined; runId: string } | undefined;

async function readAttemptRun(owner: WorktreeOwner, childId: string): Promise<AttemptRun> {
	if (owner.kind !== "vf-run") return undefined;

	const state = await readAttemptRunState(owner, childId);

	return state.final ? { ...state, runId: owner.runId } : state;
}

/**
 * The record before the claim is taken, or undefined when it cannot be read
 * yet: a launch takes the claim before it writes record.json, so the record
 * is judged again under the claim.
 */
async function peekRecord(folder: string): Promise<WorktreeRecord | undefined> {
	try {
		return await readRecord(folder);
	} catch (error) {
		if (error instanceof ChildWorktreeError && error.code === "malformed-record") return undefined;

		throw error;
	}
}

/** The child's claim, or undefined when its holder runs or is not proven stopped. An unreadable claim fails. */
async function takeClaim(run: SweepRun, folder: string): Promise<Claim | undefined> {
	try {
		return await acquireClaim(folder, run.claimant, {
			isGone: (holder) => run.isGone({ pid: holder.pid, pgid: holder.pgid }),
		});
	} catch (error) {
		if (error instanceof ChildWorktreeError && error.code === "claim-held") return undefined;

		throw error;
	}
}

/**
 * Why the recorded worktree is not where this repository's child worktrees
 * live, or undefined when it is. The record does not store its worktree
 * root, so the allowed roots are the ones this session knows: the
 * `PI_SUBAGENT_WORKTREE_DIR` or agent-dir root of `resolveWorktreeRoot`,
 * and the root a parent passes on in `PI_SUBAGENT_WORKTREE_ROOT`. A child
 * launched under another root is listed, never captured, until Pi runs with
 * that root again. The recorded path must equal `<root>/<repository
 * key>/<child id>` as a string (the root spelled as given or as its real
 * path), so a trailing separator or dot segment never passes, and it must
 * resolve to the same place below the root's real path, so no folder below
 * the root is a link. `captureWorktree` checks Git ownership itself.
 */
async function findLayoutMismatch(run: SweepRun, record: WorktreeRecord): Promise<string | undefined> {
	const path = record.worktreePath;

	if ((await realpathOfNearestExisting(path)) === (await realpathOfNearestExisting(record.parentRoot))) {
		return `the record names its parent checkout ${record.parentRoot} as the child worktree`;
	}

	const roots = knownWorktreeRoots(run.env);
	const realRoots = await Promise.all(roots.map((root) => realpathOfNearestExisting(root)));
	const key = repositoryKey(run.commonDir);

	const expectedIn = (bases: readonly string[]): string[] =>
		bases.map((root) => childWorktreePath(root, key, record.childId));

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

/** The worktree roots this session knows: `resolveWorktreeRoot` and the root a parent passes on. */
function knownWorktreeRoots(env: NodeJS.ProcessEnv): string[] {
	const passedRoot = env.PI_SUBAGENT_WORKTREE_ROOT?.trim();

	return [resolveWorktreeRoot(env), ...(passedRoot ? [resolve(passedRoot)] : [])];
}

/**
 * Remove this repository's folder `<root>/<repository key>` under each known
 * root when no child worktree is left in it, also one left empty by an
 * earlier version, which removed only the child folders.
 */
async function removeEmptyRepositoryFolders(commonDir: string, env: NodeJS.ProcessEnv): Promise<void> {
	const key = repositoryKey(commonDir);

	await Promise.all(knownWorktreeRoots(env).map((root) => removeFolderIfEmpty(join(root, key))));
}

/** Capture a child proven stopped and name what the capture did in the notice. */
async function captureStoppedChild(
	run: SweepRun,
	child: SweptChild,
	folder: string,
	record: WorktreeRecord,
	attempt: { runId: string; index: number; branch: string } | undefined,
): Promise<void> {
	const outcome = await captureRecordedWorktree({ commonDir: run.commonDir, folder, record, attempt });

	if (outcome.kind === "removed") run.notice.saved.push({ ...child, branch: record.branch, outcome: "removed" });
	else if (outcome.kind === "rescued")
		run.notice.saved.push({ ...child, branch: outcome.rescueBranch, outcome: "rescued" });
	else keep(run, child, outcome.reason);
}

/**
 * The part of a child's sweep that runs under its claim. Returns true when
 * the records folder, and with it the claim, was removed.
 */
async function sweepClaimedChild(run: SweepRun, child: SweptChild, folder: string): Promise<boolean> {
	const record = await readRecord(folder);

	child.worktreePath = record.worktreePath;

	if (record.childId !== child.childId) {
		keep(run, child, `the record in ${folder} names child ${record.childId}, not the folder's child ${child.childId}`);

		return false;
	}

	const attemptRun = await readAttemptRun(record.owner, record.childId);

	// A VF attempt's folder stays while its run record is not final, whatever the supervisor's state.
	if (attemptRun?.final === false) return false;

	if (attemptRun?.final && attemptRun.attempt === undefined) {
		keep(run, child, `the record of run ${attemptRun.runId} lists no attempt with child id ${record.childId}`);

		return false;
	}

	if (!(await pathExists(record.worktreePath))) {
		// The work is on the branch, waiting for integration; resume still needs the records.
		if ((await readBranchTip(run.commonDir, record.branch)) !== null) return false;

		await removeRecordsFolder(folder);
		run.notice.deletedRecords.push(folder);

		return true;
	}

	const layoutMismatch = await findLayoutMismatch(run, record);

	if (layoutMismatch !== undefined) {
		keep(run, child, layoutMismatch);

		return false;
	}

	// Capturing again would add a rescue branch on every sweep, or retry what a person must look at.
	if (record.state === "captured") {
		keep(run, child, CAPTURED_KEPT_REASON);

		return false;
	}

	// A VF attempt is spawned by its supervisor, which records the process in the run record.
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

	// Git cannot capture a folder it lost track of; the sweep only compares the folder with the branch and deletes it.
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

/** Release the claim after `failure`; a failed release is added to the error, never hidden. */
async function releaseAfterFailure(claim: Claim, failure: Error): Promise<Error> {
	try {
		await claim.release();

		return failure;
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		return new Error(`${failure.message}; releasing the claim of ${claim.folder} failed as well: ${reason}`);
	}
}

async function sweepChild(run: SweepRun, child: SweptChild): Promise<void> {
	const folder = recordsFolder(run.commonDir, child.childId);
	const early = await peekRecord(folder);

	if (early !== undefined) child.worktreePath = early.worktreePath;

	const takeover = await findLeftoverTakeover(folder);

	if (takeover !== undefined) {
		keep(run, child, takeover.message);

		return;
	}

	// Read before the claim, so a live supervisor's run is never even claimed; judged again under the claim.
	if (early !== undefined && (await readAttemptRun(early.owner, early.childId))?.final === false) return;

	const claim = await takeClaim(run, folder);

	if (claim === undefined) return;

	let removed: boolean;

	try {
		removed = await sweepClaimedChild(run, child, folder);
	} catch (error) {
		throw await releaseAfterFailure(claim, error instanceof Error ? error : new Error(String(error)));
	}

	if (!removed) await claim.release();
}

/**
 * Sweep the repository that contains `options.cwd`. Returns null at once when
 * `cwd` is outside a Git repository or `<git common dir>/pi-subagents/` does
 * not exist; then no Git command runs beyond `describeCheckout`. A failure
 * with one child lists it as kept with the error and never stops the sweep of
 * the others.
 */
export async function sweepLeftoverWorktrees(options: SweepOptions): Promise<SweepNotice | null> {
	const checkout = await findCheckout(options.cwd);

	if (checkout === undefined) return null;

	const namespace = recordsNamespace(checkout.commonDir);
	const childIds = await listChildFolders(namespace);

	if (childIds === undefined) return null;

	const notice: SweepNotice = { saved: [], kept: [], deletedRecords: [], removedUnregistered: [] };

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
			// One child at a time keeps the Git calls bounded and the notice in name order.
			// oxlint-disable-next-line no-await-in-loop
			await sweepChild(run, child);
		} catch (error) {
			keep(run, child, error instanceof Error ? error.message : String(error));
		}
	}

	await removeEmptyRepositoryFolders(run.commonDir, run.env);

	return notice;
}

/** One line per saved branch, kept folder, and deleted records folder. */
export function formatSweepNotice(notice: SweepNotice): string {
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

	const deleted = notice.deletedRecords.map(
		(folder) => `Deleted the records folder ${folder}: its worktree and child branch are gone.`,
	);

	return [...saved, ...removedUnregistered, ...kept, ...deleted].join("\n");
}
