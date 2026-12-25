import type { RunningChildWorktree } from "./worktree-record-writes.ts";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type PersistedWorktreeLaunchMetadata, subagentSessionFileId } from "../../session/session-files.ts";
import type { ParentClosePolicy, RunningSubagent } from "../../types.ts";
import { type ClaimedWorktree, createClaimedWorktree, discardClaimedWorktree } from "../claimed-worktree.ts";
import { ChildWorktreeError, type ChildWorktreeErrorCode, failureAfterCleanup } from "../errors.ts";
import { type Checkout, describeCheckout, isPhysicallyWithin, launchWorktreeRoot, shortChildId } from "../paths.ts";
import { recordContinuedChild } from "../keep-marker.ts";
import { resolveHead, snapshotCheckout } from "../snapshot.ts";
import {
	type FolderWorktree,
	INHERITED,
	launchedFolderWorktree,
	launchedRepositoryRoot,
	type OwnWorktree,
} from "../../launch-contract/child-launch-env.ts";

export interface WorktreeFallback {
	folder: string;
	reason: string;
}

export interface LaunchedChildWorktree extends ClaimedWorktree {
	childCwd: string;
	metadata: PersistedWorktreeLaunchMetadata;
}

function launchRepositoryRoot(parentRoot: string) {
	return launchedRepositoryRoot() ?? parentRoot;
}

interface ChildWorktreePlacement {
	worktree: LaunchedChildWorktree | undefined;
	fallback: WorktreeFallback | undefined;
}

const FALLBACK_REASONS: Partial<Record<ChildWorktreeErrorCode, string>> = {
	"not-a-repository": "it is not inside a Git repository",
	"no-commits": "its current branch has no commits yet",
};

const NO_SESSION_FILE_REASON = "this session has no session file";

export function worktreeFallbackWarning(running: Pick<RunningSubagent, "name" | "worktreeFallback">) {
	const fallback = running.worktreeFallback;

	if (!fallback) return undefined;

	return `Warning: sub-agent "${running.name}" works directly in ${fallback.folder}, not in a child worktree: ${fallback.reason}. Its edits land there, and its result has no handoff to integrate.`;
}

async function describeLaunchCheckout(sourceCwd: string) {
	try {
		const checkout = await describeCheckout(sourceCwd);
		await resolveHead(checkout);

		return { checkout };
	} catch (error) {
		const reason = error instanceof ChildWorktreeError ? FALLBACK_REASONS[error.code] : undefined;

		if (reason !== undefined) return { fallback: { folder: sourceCwd, reason } };

		throw error;
	}
}

export interface ChildWorktreeRequest {
	agent: string;
	sourceCwd: string;
	childSessionFile: string;
	parentSessionId: string;
	parentSessionFile: string | null;
}

export async function prepareChildWorktree(request: ChildWorktreeRequest) {
	const { sourceCwd, parentSessionFile } = request;

	if (!parentSessionFile)
		return {
			worktree: undefined,
			fallback: { folder: sourceCwd, reason: NO_SESSION_FILE_REASON },
		} satisfies ChildWorktreePlacement;

	const located = await describeLaunchCheckout(sourceCwd);

	if ("fallback" in located)
		return { worktree: undefined, fallback: located.fallback } satisfies ChildWorktreePlacement;

	return {
		worktree: await createLaunchWorktree(request, located.checkout, parentSessionFile),
		fallback: undefined,
	} satisfies ChildWorktreePlacement;
}

async function createLaunchWorktree(request: ChildWorktreeRequest, checkout: Checkout, parentSessionFile: string) {
	const root = launchWorktreeRoot();
	const childSessionId = subagentSessionFileId(request.childSessionFile);
	const childId = shortChildId(childSessionId);
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });

	const { claim, created } = await createClaimedWorktree(
		{
			checkout,
			snapshotCommit: snapshot.commit,
			root,
			relativeCwd: checkout.relativePath,
			childSessionId,
			childId,
			agent: request.agent,
			owner: { kind: "session", sessionFile: parentSessionFile },
		},
		request.parentSessionId,
	);

	const repositoryRoot = launchRepositoryRoot(checkout.topLevel);

	const worktree: LaunchedChildWorktree = {
		claim,
		created,
		childCwd: join(created.worktreePath, checkout.relativePath),
		metadata: {
			childId,
			recordsFolder: created.recordsFolder,
			worktreePath: created.worktreePath,
			branch: created.branch,
			snapshotCommit: created.record.snapshotCommit,
			parentRoot: checkout.topLevel,
			relativeCwd: checkout.relativePath,
			commonDir: checkout.commonDir,
			root,
			repositoryRoot,
		},
	};

	return runDiscardingOnFailure(worktree, async () => {
		await mkdir(worktree.childCwd, { recursive: true });

		return worktree;
	});
}

export interface ProvisionedChildWorktree {
	root: string;
	worktreePath: string;
	parentRoot: string;
	recordsFolder: string;
	branch: string;
}

export function provisionedOwnWorktree(worktree: ProvisionedChildWorktree) {
	return { ...worktree, repositoryRoot: launchRepositoryRoot(worktree.parentRoot) } satisfies OwnWorktree;
}

export class ChildMayHaveStartedError extends Error {}

export async function runDiscardingOnFailure<T>(worktree: LaunchedChildWorktree | undefined, step: () => Promise<T>) {
	if (!worktree) return step();

	try {
		return await step();
	} catch (error) {
		if (error instanceof ChildMayHaveStartedError) {
			throw new Error(
				`${error.message}; the child may have started, so its child worktree ${worktree.created.worktreePath}, branch ${worktree.created.branch}, records, and claim are kept`,
				{ cause: error },
			);
		}

		throw await failureAfterCleanup(
			error instanceof Error ? error : new Error(String(error)),
			"cleaning up the child worktree",
			() => discardClaimedWorktree(worktree),
		);
	}
}

export function noOwnWorktree() {
	return {
		root: launchWorktreeRoot(),
		worktreePath: "",
		parentRoot: "",
		recordsFolder: "",
		branch: "",
		repositoryRoot: launchedRepositoryRoot() ?? INHERITED,
	} satisfies OwnWorktree;
}

export function runningChildWorktree(
	worktree: LaunchedChildWorktree | undefined,
	writeRecord?: RunningChildWorktree["writeRecord"],
) {
	if (!worktree) return undefined;

	return {
		claim: worktree.claim,
		record: worktree.created.record,
		recordsFolder: worktree.created.recordsFolder,
		commonDir: worktree.metadata.commonDir,
		writeRecord,
	} satisfies RunningChildWorktree;
}

export function childFolderWorktree(own: FolderWorktree | undefined, childCwd: string) {
	const inherited = launchedFolderWorktree();

	return own ?? (inherited && isPhysicallyWithin(childCwd, inherited.worktreePath) ? inherited : undefined);
}

export async function keepFolderWorktreeForContinuedChild(child: {
	name: string;
	cwd: string;
	parentClosePolicy: ParentClosePolicy;
}) {
	const folder = launchedFolderWorktree();

	if (child.parentClosePolicy !== "continue" || folder === undefined) return;

	if (!isPhysicallyWithin(child.cwd, folder.worktreePath)) return;

	try {
		await recordContinuedChild(folder.recordsFolder, { name: child.name, cwd: child.cwd });
	} catch (error) {
		throw new Error(
			`the launch of ${child.name} was refused: it would outlive this session in ${child.cwd}, a folder of the child worktree ${folder.worktreePath} (parent-close-policy: continue), and recording that in ${folder.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}
