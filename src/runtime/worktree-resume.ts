import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { Value } from "typebox/value";
import { type PersistedWorktreeLaunchMetadata, subagentSessionFileId } from "../session/session-files.ts";
import { readWorktreeSidecar, writeWorktreeSidecar } from "../session/worktree-sidecar.ts";
import type { RunningChildWorktree } from "../types.ts";
import { createChildWorktree, recreateChildWorktree, removeRecreatedWorktree } from "../worktree/create.ts";
import { readBranchTip, runGit, stripFinalNewline } from "../worktree/git.ts";
import { isProcessProvenGone } from "../worktree/liveness.ts";
import {
	childBranchName,
	childWorktreePath,
	describeCheckout,
	listProtectedRoots,
	pathForms,
	realpathOfNearestExisting,
	repositoryKey,
} from "../worktree/paths.ts";
import { CHILD_FILE, MISSING_ENTRY_SCHEMA, pathExists, RECORD_FILE } from "../worktree/record-files.ts";
import {
	acquireClaim,
	type Claim,
	readChildIdentity,
	readRecord,
	recordsFolder,
	removeRecordsFolder,
	type WorktreeOwner,
	type WorktreeRecord,
} from "../worktree/record.ts";
import { snapshotCheckout } from "../worktree/snapshot.ts";
import { readOwnProcessGroup } from "./process-group-liveness.ts";

/**
 * Resume of a worktree child (plan decisions 6 and 10). Under the claim, the
 * child gets its worktree back before it starts. First, when a record (or a
 * `child.json`) exists, the identity in `child.json` must be proven gone
 * (decision 7) before anything is changed; a live or unconfirmed child, or a
 * record without an identity, fails with an error naming the folder. Then:
 *
 * | Folder  | Child branch | Outcome                                                                                   |
 * |---------|--------------|-------------------------------------------------------------------------------------------|
 * | present | any          | reuse, when the record matches and HEAD is on the existing child branch; else an error naming the folder |
 * | missing | exists       | recreate at the stored path from the branch (a missing registration there is unlocked and pruned first), copy includes again |
 * | missing | deleted      | a new launch snapshot and branch when no handoff with changes was ever delivered; else an error |
 *
 * Only a child whose records folder is gone (the sweep or a no-change run
 * end removed it) has no identity to prove; it can only take the last row.
 *
 * Every error names the session, and a failure releases the claim. The
 * resumed run then holds the claim in its running entry, so the run end
 * (`worktree-run-end.ts`) captures it and reports the whole range and the
 * run's own range from the sidecar's last capture.
 */

/** The parent session that resumes the child: its id takes the claim, its file owns a record made anew. */
export interface WorktreeResumeParent {
	sessionId: string;
	sessionFile: string | undefined;
}

export interface WorktreeResumeInput {
	/** The child's session file. */
	sessionFile: string;
	/** The worktree launch metadata, anchored to the session's first launch entry. */
	metadata: PersistedWorktreeLaunchMetadata;
	/** The agent the session was launched as; names the branch when the record is gone. */
	agent: string | undefined;
	parent: WorktreeResumeParent | undefined;
}

export interface PreparedWorktreeResume {
	/** The running entry's worktree: the resumed run holds this claim until its run end. */
	worktree: RunningChildWorktree;
	/** The launch metadata to run with; a new launch snapshot changes `snapshotCommit`. */
	metadata: PersistedWorktreeLaunchMetadata;
	/** Undo a resume whose child never started: remove a worktree this resume made (never a branch), then release the claim. */
	abandon(): Promise<void>;
}

/** What one resume did so far: whether it made the worktree folder, which a failure removes again. */
interface ResumeProgress {
	made: boolean;
}

function resumeError(sessionFile: string, reason: string, cause?: Error): Error {
	return new Error(`Cannot resume the worktree child of session ${sessionFile}: ${reason}`, { cause });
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

/** `record.json`, or null when it does not exist (the sweep removed the records folder). A malformed one fails closed. */
async function readExistingRecord(folder: string): Promise<WorktreeRecord | null> {
	if (!(await pathExists(join(folder, RECORD_FILE)))) return null;

	return readRecord(folder);
}

/** The record fields that decide where the child runs and what it hands back must equal the anchored metadata. */
function assertRecordMatches(record: WorktreeRecord, metadata: PersistedWorktreeLaunchMetadata): void {
	const differs = (["childId", "worktreePath", "branch", "parentRoot", "relativeCwd"] as const).filter(
		(field) => record[field] !== metadata[field],
	);

	if (differs.length === 0) return;

	throw new Error(
		`the record in ${metadata.recordsFolder} names the worktree ${record.worktreePath} on ${record.branch}, but the session was launched in ${metadata.worktreePath} on ${metadata.branch} (differing: ${differs.join(", ")})`,
	);
}

function isNormalizedAbsolute(path: string): boolean {
	return isAbsolute(path) && normalize(path) === path && !path.endsWith("/");
}

/** Empty, or plain segments below the worktree's top level: never absolute, `.`, `..`, or empty segments. */
function isContainedRelativePath(path: string): boolean {
	return path === "" || path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

/**
 * The stored layout (decisions 5, 6, 15) before anything is touched: the
 * records folder is the child's own, the worktree path is
 * `<real root>/<repository key>/<child id>` and resolves to itself (an
 * ancestor replaced by a link would move the child out of the root), and the
 * relative cwd stays inside the worktree.
 */
async function assertStoredLayout(metadata: PersistedWorktreeLaunchMetadata): Promise<void> {
	for (const [name, path] of [
		["worktree path", metadata.worktreePath],
		["worktree root", metadata.root],
		["Git common dir", metadata.commonDir],
		["parent checkout", metadata.parentRoot],
	] as const) {
		if (!isNormalizedAbsolute(path)) throw new Error(`the stored ${name} ${path} is not a normalized absolute path`);
	}

	if (metadata.recordsFolder !== recordsFolder(metadata.commonDir, metadata.childId)) {
		throw new Error(
			`the stored records folder ${metadata.recordsFolder} is not the folder of child ${metadata.childId}`,
		);
	}

	if (!isContainedRelativePath(metadata.relativeCwd)) {
		throw new Error(`the stored relative cwd "${metadata.relativeCwd}" leaves the child worktree`);
	}

	const expected = childWorktreePath(
		await realpathOfNearestExisting(metadata.root),
		repositoryKey(metadata.commonDir),
		metadata.childId,
	);

	if (metadata.worktreePath !== expected) {
		throw new Error(`the stored worktree path ${metadata.worktreePath} is not the child's folder ${expected}`);
	}

	const resolved = await realpathOfNearestExisting(metadata.worktreePath);

	if (resolved !== metadata.worktreePath) {
		throw new Error(
			`the stored worktree path ${metadata.worktreePath} resolves to ${resolved}, outside the worktree root`,
		);
	}
}

function requireRecord(record: WorktreeRecord | null, metadata: PersistedWorktreeLaunchMetadata): WorktreeRecord {
	if (record) return record;

	throw new Error(
		`the record ${join(metadata.recordsFolder, RECORD_FILE)} is missing while the child branch or the folder ${metadata.worktreePath} exists, so their owner cannot be checked`,
	);
}

/**
 * Decision 7 for the child that last ran in the worktree: only its recorded
 * identity, proven gone, counts. A record's lifecycle state is no proof: it
 * may be left by an earlier run while a newer child, started after it, runs.
 */
async function assertChildStopped(metadata: PersistedWorktreeLaunchMetadata): Promise<void> {
	const identity = await readChildIdentity(metadata.recordsFolder);

	if (!identity) {
		throw new Error(
			`child ${metadata.childId} of the worktree ${metadata.worktreePath} is not proven stopped: it never recorded its process identity (${join(metadata.recordsFolder, CHILD_FILE)} is missing)`,
		);
	}

	if (!(await isProcessProvenGone(identity))) {
		throw new Error(
			`child ${metadata.childId} of the worktree ${metadata.worktreePath} still runs or is not proven stopped (PID ${identity.pid}, process group ${identity.pgid})`,
		);
	}
}

/** The folder must be the child's registered worktree with HEAD on the existing child branch. */
async function assertOnChildBranch(metadata: PersistedWorktreeLaunchMetadata, tip: string | null): Promise<void> {
	const folder = metadata.worktreePath;
	let checkout: Awaited<ReturnType<typeof describeCheckout>>;

	try {
		checkout = await describeCheckout(folder);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		throw new Error(`the folder ${folder} is not a worktree of the repository ${metadata.commonDir}: ${reason}`, {
			cause: error,
		});
	}

	if (checkout.topLevel !== folder || checkout.commonDir !== metadata.commonDir) {
		throw new Error(
			`the folder ${folder} is not a worktree of the repository ${metadata.commonDir} (it belongs to ${checkout.topLevel})`,
		);
	}

	const head = await runGit(folder, ["symbolic-ref", "--quiet", "HEAD"]);
	const headRef = head.status === 0 ? stripFinalNewline(head.stdout) : "a detached HEAD";

	if (headRef !== `refs/heads/${metadata.branch}` || tip === null) {
		const branchState = tip === null ? "the branch no longer exists" : `HEAD is on ${headRef}`;

		throw new Error(`the worktree ${folder} is not on the child branch ${metadata.branch}: ${branchState}`);
	}
}

/** Decision 13: every checkout of the repository plus the root of all child worktrees. */
async function protectedRoots(metadata: PersistedWorktreeLaunchMetadata): Promise<string[]> {
	return [...(await listProtectedRoots(metadata.commonDir)), ...(await pathForms(metadata.root))];
}

/**
 * Whether a child whose branch is gone ever delivered a handoff with changes.
 * The sidecar says so. Without a sidecar, a record that never saw a capture
 * proves there was none; a record with a capture means the sidecar written
 * after that capture is lost, and without either nothing tells the two
 * cases apart, so both fail closed.
 */
function assertNoChangesDelivered(sessionFile: string, record: WorktreeRecord | null, branch: string): void {
	const sidecar = readWorktreeSidecar(sessionFile);

	if (sidecar?.handoffWithChangesDelivered === true) {
		throw new Error(
			`the child branch ${branch} was deleted after this child handed back changes on it (an integrator deletes the branch to end the child); start a new launch for follow-up work`,
		);
	}

	if (sidecar === null && record?.lastCaptureCommit !== null) {
		throw new Error(
			`the child branch ${branch} was deleted, and neither a worktree sidecar nor a record without a capture shows that this child never handed back changes`,
		);
	}
}

function recordOwner(record: WorktreeRecord | null, parent: WorktreeResumeParent): WorktreeOwner {
	if (record) return record.owner;

	if (!parent.sessionFile) {
		throw new Error("the parent session has no session file to own the child worktree's new record");
	}

	return { kind: "session", sessionFile: parent.sessionFile };
}

/** The agent name that made the stored branch, which a new branch must carry again. */
async function assertSameNames(metadata: PersistedWorktreeLaunchMetadata, agent: string | undefined): Promise<string> {
	if (!agent || childBranchName(agent, metadata.childId) !== metadata.branch) {
		throw new Error(`the agent ${agent ?? "(unknown)"} does not name the stored child branch ${metadata.branch}`);
	}

	const folder = childWorktreePath(metadata.root, repositoryKey(metadata.commonDir), metadata.childId);

	if ((await realpathOfNearestExisting(folder)) !== metadata.worktreePath) {
		throw new Error(`a new child worktree would go to ${folder}, not to the stored path ${metadata.worktreePath}`);
	}

	return agent;
}

/**
 * The branch is gone and no handoff with changes was delivered: take a new
 * launch snapshot of the parent checkout and create the branch and worktree
 * as at a first launch, with the same child id. The sidecar starts over, so
 * the next handoff's ranges start at the new snapshot.
 */
async function createFromNewSnapshot(
	input: WorktreeResumeInput,
	parent: WorktreeResumeParent,
	record: WorktreeRecord | null,
	progress: ResumeProgress,
): Promise<WorktreeRecord> {
	const { metadata, sessionFile } = input;

	assertNoChangesDelivered(sessionFile, record, metadata.branch);

	const agent = await assertSameNames(metadata, record?.agent ?? input.agent);
	const checkout = await describeCheckout(metadata.parentRoot);

	if (checkout.topLevel !== metadata.parentRoot || checkout.commonDir !== metadata.commonDir) {
		throw new Error(`the parent checkout ${metadata.parentRoot} is no longer the checkout the child was launched from`);
	}

	const owner = recordOwner(record, parent);

	writeWorktreeSidecar(sessionFile, { lastCaptureCommit: null, handoffWithChangesDelivered: false });

	const snapshot = await snapshotCheckout(checkout);

	const created = await createChildWorktree({
		checkout,
		snapshotCommit: snapshot.commit,
		root: metadata.root,
		childId: metadata.childId,
		agent,
		record: {
			childSessionId: record?.childSessionId ?? subagentSessionFileId(sessionFile),
			childId: metadata.childId,
			agent,
			parentRoot: metadata.parentRoot,
			relativeCwd: metadata.relativeCwd,
			owner,
		},
		protectedRoots: await protectedRoots(metadata),
	});

	progress.made = true;

	return created.record;
}

/** Bring the worktree back under the claim, by the table in this module's comment. */
async function readyWorktree(
	input: WorktreeResumeInput,
	parent: WorktreeResumeParent,
	progress: ResumeProgress,
): Promise<WorktreeRecord> {
	const { metadata } = input;
	const record = await readExistingRecord(metadata.recordsFolder);

	if (record) assertRecordMatches(record, metadata);

	// Every route below may start the child's session again, so the last child must be gone first.
	if (record || (await readChildIdentity(metadata.recordsFolder))) await assertChildStopped(metadata);

	const tip = await readBranchTip(metadata.commonDir, metadata.branch);

	if (await entryExists(metadata.worktreePath)) {
		const existing = requireRecord(record, metadata);

		await assertOnChildBranch(metadata, tip);

		return existing;
	}

	if (tip === null) return createFromNewSnapshot(input, parent, record, progress);

	const existing = requireRecord(record, metadata);

	await recreateChildWorktree({
		commonDir: metadata.commonDir,
		worktreePath: metadata.worktreePath,
		branch: metadata.branch,
		parentRoot: metadata.parentRoot,
		protectedRoots: await protectedRoots(metadata),
	});

	progress.made = true;

	return existing;
}

/** Remove what this resume made, keeping every branch, and give the claim up. */
async function abandonResume(
	claim: Claim,
	metadata: PersistedWorktreeLaunchMetadata,
	progress: ResumeProgress,
): Promise<void> {
	try {
		if (progress.made) await removeRecreatedWorktree(metadata.commonDir, metadata.worktreePath);
	} finally {
		await claim.release();
	}
}

/**
 * Undo a resume that failed under the claim. A records folder that the
 * claim itself created (the sweep had removed it) goes with the claim,
 * unless a record was written into it meanwhile.
 */
async function undoFailedResume(
	claim: Claim,
	metadata: PersistedWorktreeLaunchMetadata,
	progress: ResumeProgress,
	recordsExisted: boolean,
): Promise<void> {
	if (progress.made || recordsExisted || (await pathExists(join(claim.folder, RECORD_FILE)))) {
		await abandonResume(claim, metadata, progress);

		return;
	}

	await removeRecordsFolder(claim.folder);
}

async function failUnderClaim(input: WorktreeResumeInput, undo: () => Promise<void>, cause: Error): Promise<never> {
	try {
		await undo();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		throw resumeError(input.sessionFile, `${cause.message}; undoing the resume also failed: ${failure}`, cause);
	}

	throw resumeError(input.sessionFile, cause.message, cause);
}

/**
 * Take the claim with the parent's identity and bring the worktree back for
 * a resume. Fails with an error that names the session; then the claim is
 * released and the folder, the branch, and the records are as before, apart
 * from a pruned registration whose folder was gone.
 */
export async function prepareWorktreeResume(input: WorktreeResumeInput): Promise<PreparedWorktreeResume> {
	const { metadata, sessionFile, parent } = input;

	if (!parent) {
		throw resumeError(sessionFile, "the parent session's id is not known yet, so the claim cannot be taken");
	}

	try {
		await assertStoredLayout(metadata);
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		throw resumeError(sessionFile, cause.message, cause);
	}

	const recordsExisted = await pathExists(metadata.recordsFolder);
	let claim: Claim;

	try {
		claim = await acquireClaim(metadata.recordsFolder, {
			pid: process.pid,
			pgid: await readOwnProcessGroup(),
			sessionId: parent.sessionId,
		});
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		throw resumeError(sessionFile, cause.message, cause);
	}

	const progress: ResumeProgress = { made: false };
	let record: WorktreeRecord;

	try {
		record = await readyWorktree(input, parent, progress);

		// A source cwd that holds only ignored or no files has no folder in the branch.
		if (progress.made) await mkdir(join(metadata.worktreePath, metadata.relativeCwd), { recursive: true });
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		return failUnderClaim(input, () => undoFailedResume(claim, metadata, progress, recordsExisted), cause);
	}

	return {
		worktree: { claim, record, recordsFolder: metadata.recordsFolder, commonDir: metadata.commonDir },
		metadata: { ...metadata, snapshotCommit: record.snapshotCommit },
		abandon: () => abandonResume(claim, metadata, progress),
	};
}
