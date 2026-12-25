import type { RunningChildWorktree } from "./worktree-record-writes.ts";
import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { type PersistedWorktreeLaunchMetadata, subagentSessionFileId } from "../../session/session-files.ts";
import type { ParentClosePolicy, RunningSubagent, SubagentParamsInput } from "../../types.ts";
import { type CreatedWorktree, discardCreatedWorktree } from "../create.ts";
import { ChildWorktreeError, type ChildWorktreeErrorCode } from "../errors.ts";
import { type Checkout, describeCheckout, isWithin, resolveWorktreeRoot, shortChildId } from "../paths.ts";
import { recordContinuedChild } from "../keep-marker.ts";
import { acquireClaim, type Claim } from "../claim.ts";
import { recordsFolder } from "../record-files.ts";
import { removeRecordsFolder } from "../records-removal.ts";
import { resolveHead } from "../snapshot.ts";
import { createFromLaunchSnapshot, failureAfterCleanup, ownClaimant } from "./worktree-creation.ts";
import {
	type FolderWorktree,
	INHERITED,
	launchedFolderWorktree,
	launchedRepositoryRoot,
	launchedWorktreeRoot,
	type OwnWorktree,
} from "../../launch/child-launch-env.ts";
import { resolveSubagentWorktree } from "../../launch/policy.ts";
import type { PreparedSubagentLaunch, SubagentLaunchContext } from "../../launch/prep.ts";
import { buildSourceSkillLaunchArgs } from "../../launch/skills/skills.ts";

export interface WorktreeFallback {
	folder: string;
	reason: string;
}

export interface LaunchedChildWorktree {
	claim: Claim;
	created: CreatedWorktree;
	childCwd: string;
	metadata: PersistedWorktreeLaunchMetadata;
}

function launchRepositoryRoot(parentRoot: string) {
	return launchedRepositoryRoot() ?? parentRoot;
}

export function launchWorktreeRoot() {
	return resolve(launchedWorktreeRoot() ?? resolveWorktreeRoot(process.env));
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

const FAILED_CLEANUP = "cleaning up the child worktree";

async function failureAfterEndingClaim(claim: Claim, cause: Error) {
	const keepsRecords = cause instanceof ChildWorktreeError && cause.code === "rollback-incomplete";

	return failureAfterCleanup(cause, FAILED_CLEANUP, () =>
		keepsRecords ? claim.release() : removeRecordsFolder(claim.folder),
	);
}

export async function prepareChildWorktree(
	params: Pick<SubagentParamsInput, "agent" | "forcedCwd">,
	prepared: PreparedSubagentLaunch,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
) {
	if (!resolveSubagentWorktree(prepared.agentDefs) || params.forcedCwd)
		return { worktree: undefined, fallback: undefined } satisfies ChildWorktreePlacement;

	const sourceCwd = prepared.runtimePaths.targetCwdForSession;
	const parentSessionFile = prepared.sessionFile;

	if (!parentSessionFile)
		return {
			worktree: undefined,
			fallback: { folder: sourceCwd, reason: NO_SESSION_FILE_REASON },
		} satisfies ChildWorktreePlacement;

	const located = await describeLaunchCheckout(sourceCwd);

	if ("fallback" in located)
		return { worktree: undefined, fallback: located.fallback } satisfies ChildWorktreePlacement;

	return {
		worktree: await createLaunchWorktree(params, prepared, ctx, located.checkout, parentSessionFile),
		fallback: undefined,
	} satisfies ChildWorktreePlacement;
}

async function createLaunchWorktree(
	params: Pick<SubagentParamsInput, "agent">,
	prepared: PreparedSubagentLaunch,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
	checkout: Checkout,
	parentSessionFile: string,
) {
	const root = launchWorktreeRoot();
	const childSessionId = subagentSessionFileId(prepared.subagentSessionFile);
	const childId = shortChildId(childSessionId);

	const claim = await acquireClaim(
		recordsFolder(checkout.commonDir, childId),
		await ownClaimant(ctx.sessionManager.getSessionId()),
	);

	let created: CreatedWorktree;

	try {
		created = await createFromLaunchSnapshot({
			checkout,
			root,
			relativeCwd: checkout.relativePath,
			childSessionId,
			childId,
			agent: params.agent,
			owner: { kind: "session", sessionFile: parentSessionFile },
		});
	} catch (error) {
		throw await failureAfterEndingClaim(claim, error instanceof Error ? error : new Error(String(error)));
	}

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

async function discardLaunchedWorktree(worktree: LaunchedChildWorktree) {
	try {
		await discardCreatedWorktree(worktree.created);
	} catch (error) {
		await worktree.claim.release();
		throw error;
	}

	await removeRecordsFolder(worktree.claim.folder);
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

		throw await failureAfterCleanup(error instanceof Error ? error : new Error(String(error)), FAILED_CLEANUP, () =>
			discardLaunchedWorktree(worktree),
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

export async function childSkillLaunchArgs(
	worktree: LaunchedChildWorktree | ProvisionedChildWorktree | undefined,
	prepared: PreparedSubagentLaunch,
) {
	if (!worktree) return prepared.skillLaunchPlan.launchArgs;

	return buildSourceSkillLaunchArgs(prepared.skillLaunchPlan, {
		cwd: prepared.runtimePaths.targetCwdForSession,
		agentDir: prepared.runtimePaths.effectiveAgentConfigDir,
		extensionSpecs: prepared.effectiveExtensions,
		projectTrusted: prepared.projectTrusted,
	});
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

function realPathOrUndefined(path: string) {
	try {
		return realpathSync(path);
	} catch {
		return undefined;
	}
}

function physicalPath(path: string) {
	const rest: string[] = [];
	let folder = resolve(path);
	let real = realPathOrUndefined(folder);

	while (real === undefined && dirname(folder) !== folder) {
		rest.unshift(basename(folder));
		folder = dirname(folder);
		real = realPathOrUndefined(folder);
	}

	return join(real ?? folder, ...rest);
}

// WARNING: compare physical paths only: a cwd spelled inside the worktree can be a link to a folder outside it.
function isInsideWorktree(worktreePath: string, cwd: string) {
	return isWithin(physicalPath(cwd), physicalPath(worktreePath));
}

export function childFolderWorktree(own: FolderWorktree | undefined, childCwd: string) {
	const inherited = launchedFolderWorktree();

	return own ?? (inherited && isInsideWorktree(inherited.worktreePath, childCwd) ? inherited : undefined);
}

export async function keepFolderWorktreeForContinuedChild(child: {
	name: string;
	cwd: string;
	parentClosePolicy: ParentClosePolicy;
}) {
	const folder = launchedFolderWorktree();

	if (child.parentClosePolicy !== "continue" || folder === undefined) return;

	if (!isInsideWorktree(folder.worktreePath, child.cwd)) return;

	try {
		await recordContinuedChild(folder.recordsFolder, { name: child.name, cwd: child.cwd });
	} catch (error) {
		throw new Error(
			`the launch of ${child.name} was refused: it would outlive this session in ${child.cwd}, a folder of the child worktree ${folder.worktreePath} (parent-close-policy: continue), and recording that in ${folder.recordsFolder} failed: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}
