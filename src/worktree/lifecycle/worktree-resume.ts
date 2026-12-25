import type { RunningChildWorktree } from "./worktree-record-writes.ts";
import { mkdir } from "node:fs/promises";
import { isAbsolute, join, normalize } from "node:path";
import { type PersistedWorktreeLaunchMetadata, subagentSessionFileId } from "../../session/session-files.ts";
import { ChildMayHaveStartedError } from "./worktree-launch.ts";
import { assertMayStartNewBranch, resetSidecarForNewBranch } from "./worktree-sidecar.ts";
import { failureAfterCleanup } from "../errors.ts";
import { snapshotCheckout } from "../snapshot.ts";
import {
	createChildWorktree,
	discardCreatedWorktree,
	recreateChildWorktree,
	removeRecreatedWorktree,
} from "../create.ts";
import { readBranchTip, runGit, stripFinalNewline } from "../git.ts";
import { isProcessProvenGone } from "../liveness.ts";
import {
	childBranchName,
	childWorktreePath,
	describeCheckout,
	realpathOfNearestExisting,
	repositoryKey,
} from "../paths.ts";
import { acquireClaim, type Claim, ownClaimant } from "../claim.ts";
import {
	readChildIdentity,
	readRecord,
	removeChildIdentity,
	writeChildIdentity,
	writeRecord,
	type WorktreeOwner,
	type WorktreeRecord,
} from "../record.ts";
import { CHILD_FILE, pathExists, RECORD_FILE, recordsFolder } from "../record-files.ts";
import { removeRecordsFolder } from "../records-removal.ts";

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

export class ChildNotStartedError extends Error {}

export type DeliverChild = (deliver: () => Promise<void>) => Promise<void>;

export interface PreparedWorktreeResume {
	worktree: RunningChildWorktree;
	metadata: PersistedWorktreeLaunchMetadata;
	start<T>(start: (deliverChild: DeliverChild) => Promise<T>): Promise<T>;
}

type UndoStep = () => Promise<void>;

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
	undo: UndoStep[],
) {
	const { metadata, sessionFile } = input;

	assertMayStartNewBranch(sessionFile, record, metadata.branch);

	const agent = await assertSameNames(metadata, record?.agent ?? input.agent);
	const checkout = await describeCheckout(metadata.parentRoot);

	if (checkout.topLevel !== metadata.parentRoot || checkout.commonDir !== metadata.commonDir) {
		throw new Error(`the parent checkout ${metadata.parentRoot} is no longer the checkout the child was launched from`);
	}

	const owner = recordOwner(record, parent);

	resetSidecarForNewBranch(sessionFile);

	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });

	const created = await createChildWorktree({
		checkout,
		snapshotCommit: snapshot.commit,
		root: metadata.root,
		relativeCwd: metadata.relativeCwd,
		childSessionId: record?.childSessionId ?? subagentSessionFileId(sessionFile),
		childId: metadata.childId,
		agent,
		owner,
	});

	undo.push(async () => {
		await discardCreatedWorktree(created);

		if (record) await writeRecord(metadata.recordsFolder, record);
	});

	return created.record;
}

async function readyWorktree(input: WorktreeResumeInput, parent: WorktreeResumeParent, undo: UndoStep[]) {
	const { metadata } = input;
	const record = await readExistingRecord(metadata.recordsFolder);

	if (record) assertRecordMatches(record, metadata);

	if (record || (await readChildIdentity(metadata.recordsFolder))) {
		const provenGone = await assertChildStopped(metadata);

		undo.push(() => writeChildIdentity(metadata.recordsFolder, provenGone));
	}

	const tip = await readBranchTip(metadata.commonDir, metadata.branch);

	if (await pathExists(metadata.worktreePath)) {
		const existing = requireRecord(record, metadata);

		await assertOnChildBranch(metadata, tip);

		return { record: existing, made: false };
	}

	if (tip === null) return { record: await createFromNewSnapshot(input, parent, record, undo), made: true };

	const existing = requireRecord(record, metadata);

	await recreateChildWorktree({
		commonDir: metadata.commonDir,
		root: metadata.root,
		worktreePath: metadata.worktreePath,
		branch: metadata.branch,
		parentRoot: metadata.parentRoot,
	});

	undo.push(() => removeRecreatedWorktree(metadata.commonDir, metadata.worktreePath));

	return { record: existing, made: true };
}

async function rollBackResume(claim: Claim, undo: readonly UndoStep[], recordsExisted: boolean) {
	let recordsFolderIsOurs: boolean;

	try {
		// oxlint-disable-next-line no-await-in-loop -- the steps are undone last to first
		for (const step of undo.toReversed()) await step();

		recordsFolderIsOurs = !recordsExisted && !(await pathExists(join(claim.folder, RECORD_FILE)));
	} catch (error) {
		await claim.release();

		throw error;
	}

	if (recordsFolderIsOurs) await removeRecordsFolder(claim.folder);
	else await claim.release();
}

async function deliverIntoWorktree(worktree: RunningChildWorktree, deliver: () => Promise<void>) {
	await removeChildIdentity(worktree.recordsFolder);

	try {
		await deliver();
	} catch (error) {
		if (error instanceof ChildNotStartedError) throw error;

		const { worktreePath, branch } = worktree.record;
		const reason = error instanceof Error ? error.message : String(error);

		throw new ChildMayHaveStartedError(
			`${reason}; the resumed child may have started, so its worktree ${worktreePath}, the branch ${branch}, and the records in ${worktree.recordsFolder} are kept, not proven stopped, until the child records its identity`,
			{ cause: error },
		);
	}
}

async function startInWorktree<T>(
	worktree: RunningChildWorktree,
	abandon: () => Promise<void>,
	start: (deliverChild: DeliverChild) => Promise<T>,
) {
	try {
		return await start((deliver) => deliverIntoWorktree(worktree, deliver));
	} catch (error) {
		if (error instanceof ChildMayHaveStartedError) {
			await worktree.claim.release();

			throw error;
		}

		const cause = error instanceof Error ? error : new Error(String(error));

		throw await failureAfterCleanup(cause, "giving the child worktree back", abandon);
	}
}

async function takeWorktreeBack(input: WorktreeResumeInput) {
	const { metadata, parent } = input;

	if (!parent) throw new Error("the parent session's id is not known yet, so the claim cannot be taken");

	await assertStoredLayout(metadata);

	const recordsExisted = await pathExists(metadata.recordsFolder);
	const claim = await acquireClaim(metadata.recordsFolder, await ownClaimant(parent.sessionId));
	const undo: UndoStep[] = [];
	const abandon = () => rollBackResume(claim, undo, recordsExisted);

	try {
		const { record, made } = await readyWorktree(input, parent, undo);

		if (made) await mkdir(join(metadata.worktreePath, metadata.relativeCwd), { recursive: true });

		const { recordsFolder: folder, commonDir } = metadata;
		const worktree: RunningChildWorktree = { claim, record, recordsFolder: folder, commonDir };

		return {
			worktree,
			metadata: { ...metadata, snapshotCommit: record.snapshotCommit },
			start: (start) => startInWorktree(worktree, abandon, start),
		} satisfies PreparedWorktreeResume;
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));

		throw await failureAfterCleanup(cause, "undoing the resume", abandon);
	}
}

export async function prepareWorktreeResume(input: WorktreeResumeInput) {
	try {
		return await takeWorktreeBack(input);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);

		throw new Error(`Cannot resume the worktree child of session ${input.sessionFile}: ${reason}`, { cause: error });
	}
}
