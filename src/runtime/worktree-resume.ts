import { lstat, mkdir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { Value } from "typebox/value";
import { type PersistedWorktreeLaunchMetadata, subagentSessionFileId } from "../session/session-files.ts";
import { readWorktreeSidecar, writeWorktreeSidecar } from "../session/worktree-sidecar.ts";
import type { RunningChildWorktree } from "../types.ts";
import {
	createChildWorktree,
	type CreatedWorktree,
	discardCreatedWorktree,
	recreateChildWorktree,
	removeRecreatedWorktree,
} from "../worktree/create.ts";
import { readBranchTip, runGit, stripFinalNewline } from "../worktree/git.ts";
import { isProcessProvenGone, type ProcessIdentity } from "../worktree/liveness.ts";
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
	removeChildIdentity,
	writeChildIdentity,
	writeRecord,
	type WorktreeOwner,
	type WorktreeRecord,
} from "../worktree/record.ts";
import { removeRecordsFolder } from "../worktree/records-removal.ts";
import { snapshotCheckout } from "../worktree/snapshot.ts";
import { readOwnProcessGroup } from "./process-group-liveness.ts";

export interface WorktreeResumeParent {
	sessionId: string;
	sessionFile: string | undefined;
	sessionTitle?: string | undefined;
}

export interface WorktreeResumeInput {
	sessionFile: string;
	metadata: PersistedWorktreeLaunchMetadata;
	agent: string | undefined;
	parent: WorktreeResumeParent | undefined;
}

export interface PreparedWorktreeResume {
	worktree: RunningChildWorktree;
	metadata: PersistedWorktreeLaunchMetadata;
	abandon(): Promise<void>;
	releaseAfterUncertainStart(): Promise<void>;
	invalidateChildIdentity(): Promise<void>;
}

interface ResumeProgress {
	made: boolean;
	provenGone: ProcessIdentity | null;
	created: CreatedWorktree | undefined;
	replacedRecord: WorktreeRecord | null;
}

function resumeError(sessionFile: string, reason: string, cause?: Error) {
	return new Error(`Cannot resume the worktree child of session ${sessionFile}: ${reason}`, { cause });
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

async function readExistingRecord(folder: string) {
	if (!(await pathExists(join(folder, RECORD_FILE)))) return null;

	return readRecord(folder);
}

function assertRecordMatches(record: WorktreeRecord, metadata: PersistedWorktreeLaunchMetadata) {
	const differs = (["childId", "worktreePath", "branch", "parentRoot", "relativeCwd"] as const).filter(
		(field) => record[field] !== metadata[field],
	);

	if (differs.length === 0) return;

	throw new Error(
		`the record in ${metadata.recordsFolder} names the worktree ${record.worktreePath} on ${record.branch}, but the session was launched in ${metadata.worktreePath} on ${metadata.branch} (differing: ${differs.join(", ")})`,
	);
}

function isNormalizedAbsolute(path: string) {
	return isAbsolute(path) && normalize(path) === path && !path.endsWith("/");
}

function isContainedRelativePath(path: string) {
	return path === "" || path.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");
}

async function assertStoredLayout(metadata: PersistedWorktreeLaunchMetadata) {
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

function requireRecord(record: WorktreeRecord | null, metadata: PersistedWorktreeLaunchMetadata) {
	if (record) return record;

	throw new Error(
		`the record ${join(metadata.recordsFolder, RECORD_FILE)} is missing while the child branch or the folder ${metadata.worktreePath} exists, so their owner cannot be checked`,
	);
}

async function assertChildStopped(metadata: PersistedWorktreeLaunchMetadata) {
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

	return identity;
}

async function assertOnChildBranch(metadata: PersistedWorktreeLaunchMetadata, tip: string | null) {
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

async function protectedRoots(metadata: PersistedWorktreeLaunchMetadata) {
	return [...(await listProtectedRoots(metadata.commonDir)), ...(await pathForms(metadata.root))];
}

function assertNoChangesDelivered(sessionFile: string, record: WorktreeRecord | null, branch: string) {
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

function recordOwner(record: WorktreeRecord | null, parent: WorktreeResumeParent) {
	if (record) return record.owner;

	if (!parent.sessionFile) {
		throw new Error("the parent session has no session file to own the child worktree's new record");
	}

	return { kind: "session", sessionFile: parent.sessionFile } satisfies WorktreeOwner;
}

async function assertSameNames(metadata: PersistedWorktreeLaunchMetadata, agent: string | undefined) {
	if (!agent || childBranchName(agent, metadata.childId) !== metadata.branch) {
		throw new Error(`the agent ${agent ?? "(unknown)"} does not name the stored child branch ${metadata.branch}`);
	}

	const folder = childWorktreePath(metadata.root, repositoryKey(metadata.commonDir), metadata.childId);

	if ((await realpathOfNearestExisting(folder)) !== metadata.worktreePath) {
		throw new Error(`a new child worktree would go to ${folder}, not to the stored path ${metadata.worktreePath}`);
	}

	return agent;
}

async function createFromNewSnapshot(
	input: WorktreeResumeInput,
	parent: WorktreeResumeParent,
	record: WorktreeRecord | null,
	progress: ResumeProgress,
) {
	const { metadata, sessionFile } = input;

	assertNoChangesDelivered(sessionFile, record, metadata.branch);

	const agent = await assertSameNames(metadata, record?.agent ?? input.agent);
	const checkout = await describeCheckout(metadata.parentRoot);

	if (checkout.topLevel !== metadata.parentRoot || checkout.commonDir !== metadata.commonDir) {
		throw new Error(`the parent checkout ${metadata.parentRoot} is no longer the checkout the child was launched from`);
	}

	const owner = recordOwner(record, parent);

	writeWorktreeSidecar(sessionFile, { lastCaptureCommit: null, handoffWithChangesDelivered: false });

	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });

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
	progress.created = created;
	progress.replacedRecord = record;

	return created.record;
}

async function readyWorktree(input: WorktreeResumeInput, parent: WorktreeResumeParent, progress: ResumeProgress) {
	const { metadata } = input;
	const record = await readExistingRecord(metadata.recordsFolder);

	if (record) assertRecordMatches(record, metadata);

	if (record || (await readChildIdentity(metadata.recordsFolder)))
		progress.provenGone = await assertChildStopped(metadata);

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

async function rollBackResume(
	claim: Claim,
	metadata: PersistedWorktreeLaunchMetadata,
	progress: ResumeProgress,
	recordsExisted: boolean,
) {
	let recordsFolderIsOurs: boolean;

	try {
		if (progress.created) {
			await discardCreatedWorktree(progress.created);

			if (progress.replacedRecord) await writeRecord(metadata.recordsFolder, progress.replacedRecord);
		} else if (progress.made) {
			await removeRecreatedWorktree(metadata.commonDir, metadata.worktreePath);
		}

		if (progress.provenGone) await writeChildIdentity(metadata.recordsFolder, progress.provenGone);

		recordsFolderIsOurs = !recordsExisted && !(await pathExists(join(claim.folder, RECORD_FILE)));
	} catch (error) {
		await claim.release();

		throw error;
	}

	if (recordsFolderIsOurs) await removeRecordsFolder(claim.folder);
	else await claim.release();
}

async function failureUnderClaim(input: WorktreeResumeInput, undo: () => Promise<void>, cause: Error) {
	try {
		await undo();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		return resumeError(input.sessionFile, `${cause.message}; undoing the resume also failed: ${failure}`, cause);
	}

	return resumeError(input.sessionFile, cause.message, cause);
}

export async function prepareWorktreeResume(input: WorktreeResumeInput) {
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

	const progress: ResumeProgress = { made: false, provenGone: null, created: undefined, replacedRecord: null };
	let record: WorktreeRecord;

	try {
		record = await readyWorktree(input, parent, progress);

		if (progress.made) await mkdir(join(metadata.worktreePath, metadata.relativeCwd), { recursive: true });
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		throw await failureUnderClaim(input, () => rollBackResume(claim, metadata, progress, recordsExisted), cause);
	}

	return {
		worktree: { claim, record, recordsFolder: metadata.recordsFolder, commonDir: metadata.commonDir },
		metadata: { ...metadata, snapshotCommit: record.snapshotCommit },
		abandon: () => rollBackResume(claim, metadata, progress, recordsExisted),
		releaseAfterUncertainStart: () => claim.release(),
		invalidateChildIdentity: () => removeChildIdentity(metadata.recordsFolder),
	} satisfies PreparedWorktreeResume;
}
