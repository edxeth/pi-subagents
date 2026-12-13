import { realpathSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { readOwnProcessGroup } from "../runtime/process-group-liveness.ts";
import {
	type PersistedWorktreeLaunchMetadata,
	type ResumeMode,
	subagentSessionFileId,
} from "../session/session-files.ts";
import type { ParentClosePolicy, RunningChildWorktree, SubagentParamsInput, WorktreeFallback } from "../types.ts";
import { createChildWorktree, type CreatedWorktree, discardCreatedWorktree } from "../worktree/create.ts";
import { ChildWorktreeError, type ChildWorktreeErrorCode } from "../worktree/errors.ts";
import {
	type Checkout,
	describeCheckout,
	listProtectedRoots,
	pathForms,
	resolveWorktreeRoot,
	shortChildId,
} from "../worktree/paths.ts";
import { recordContinuedChild } from "../worktree/keep-marker.ts";
import { acquireClaim, type Claim, recordsFolder } from "../worktree/record.ts";
import { removeRecordsFolder } from "../worktree/records-removal.ts";
import { resolveHead, snapshotCheckout } from "../worktree/snapshot.ts";
import { resolveSubagentWorktree } from "./policy.ts";
import {
	childTrustsProject,
	getPreparedSkillLaunchArgs,
	type PreparedSubagentLaunch,
	type SubagentLaunchContext,
} from "./prep.ts";
import { buildSourceSkillLaunchArgs } from "./skills.ts";

const ROOT_ENV = "PI_SUBAGENT_WORKTREE_ROOT";

const PATH_ENV = "PI_SUBAGENT_WORKTREE_PATH";

const PARENT_ROOT_ENV = "PI_SUBAGENT_WORKTREE_PARENT_ROOT";

const RECORDS_ENV = "PI_SUBAGENT_WORKTREE_RECORDS";

const BRANCH_ENV = "PI_SUBAGENT_WORKTREE_BRANCH";

const REPOSITORY_ROOT_ENV = "PI_SUBAGENT_REPOSITORY_ROOT";

export interface LaunchedChildWorktree {
	claim: Claim;
	created: CreatedWorktree;
	childCwd: string;
	metadata: PersistedWorktreeLaunchMetadata;
	env: Record<string, string>;
}

function inheritedValue(name: string) {
	const value = process.env[name]?.trim();

	return value ? value : undefined;
}

function launchRepositoryRoot(parentRoot: string) {
	return inheritedValue(REPOSITORY_ROOT_ENV) ?? parentRoot;
}

export function launchWorktreeRoot() {
	return resolve(inheritedValue(ROOT_ENV) ?? resolveWorktreeRoot(process.env));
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

async function failureAfterCleanup(cause: Error, cleanup: () => Promise<void>) {
	try {
		await cleanup();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		return new Error(`${cause.message}; cleaning up the child worktree also failed: ${failure}`, { cause: error });
	}

	return cause;
}

async function failureAfterEndingClaim(claim: Claim, cause: Error) {
	const keepsRecords = cause instanceof ChildWorktreeError && cause.code === "rollback-incomplete";

	return failureAfterCleanup(cause, () => (keepsRecords ? claim.release() : removeRecordsFolder(claim.folder)));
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

	const claim = await acquireClaim(recordsFolder(checkout.commonDir, childId), {
		pid: process.pid,
		pgid: await readOwnProcessGroup(),
		sessionId: ctx.sessionManager.getSessionId(),
	});

	let created: CreatedWorktree;

	try {
		const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });
		const protectedRoots = [...(await listProtectedRoots(checkout.topLevel)), ...(await pathForms(root))];

		created = await createChildWorktree({
			checkout,
			snapshotCommit: snapshot.commit,
			root,
			childId,
			agent: params.agent,
			record: {
				childSessionId,
				childId,
				agent: params.agent,
				parentRoot: checkout.topLevel,
				relativeCwd: checkout.relativePath,
				owner: { kind: "session", sessionFile: parentSessionFile },
			},
			protectedRoots,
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
		env: {},
	};

	worktree.env = persistedChildWorktreeEnv(worktree.metadata);

	return runDiscardingOnFailure(worktree, async () => {
		await mkdir(worktree.childCwd, { recursive: true });

		return worktree;
	});
}

export function persistedChildWorktreeEnv(
	metadata: Pick<
		PersistedWorktreeLaunchMetadata,
		"root" | "worktreePath" | "parentRoot" | "recordsFolder" | "branch" | "repositoryRoot"
	>,
) {
	return {
		[ROOT_ENV]: metadata.root,
		[PATH_ENV]: metadata.worktreePath,
		[PARENT_ROOT_ENV]: metadata.parentRoot,
		[RECORDS_ENV]: metadata.recordsFolder,
		[BRANCH_ENV]: metadata.branch,
		[REPOSITORY_ROOT_ENV]: metadata.repositoryRoot,
	};
}

export interface ProvisionedChildWorktree {
	root: string;
	worktreePath: string;
	parentRoot: string;
	recordsFolder: string;
	branch: string;
}

export function provisionedChildWorktreeEnv(worktree: ProvisionedChildWorktree) {
	return persistedChildWorktreeEnv({ ...worktree, repositoryRoot: launchRepositoryRoot(worktree.parentRoot) });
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

		throw await failureAfterCleanup(error instanceof Error ? error : new Error(String(error)), () =>
			discardLaunchedWorktree(worktree),
		);
	}
}

export function childWorktreeEnv(worktree: LaunchedChildWorktree | undefined) {
	if (worktree) return worktree.env;

	const env: LaunchedChildWorktree["env"] = {
		[ROOT_ENV]: launchWorktreeRoot(),
		[PATH_ENV]: "",
		[PARENT_ROOT_ENV]: "",
		[RECORDS_ENV]: "",
		[BRANCH_ENV]: "",
	};

	const repositoryRoot = inheritedValue(REPOSITORY_ROOT_ENV);

	if (repositoryRoot !== undefined) env[REPOSITORY_ROOT_ENV] = repositoryRoot;

	return env;
}

export async function childSkillLaunchArgs(
	worktree: LaunchedChildWorktree | ProvisionedChildWorktree | undefined,
	prepared: PreparedSubagentLaunch,
	mode: ResumeMode,
	parentCwd: string,
) {
	if (!worktree) return getPreparedSkillLaunchArgs(prepared);

	return buildSourceSkillLaunchArgs(prepared.skillLaunchPlan, {
		cwd: prepared.runtimePaths.effectiveCwd ?? parentCwd,
		agentDir: prepared.runtimePaths.effectiveAgentConfigDir,
		extensionSpecs: prepared.effectiveExtensions,
		projectTrusted: childTrustsProject(prepared.agentDefs, mode),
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

const FOLDER_WORKTREE_ENV = "PI_SUBAGENT_FOLDER_WORKTREE";

const FOLDER_WORKTREE_RECORDS_ENV = "PI_SUBAGENT_FOLDER_WORKTREE_RECORDS";

interface FolderWorktree {
	worktreePath: string;
	recordsFolder: string;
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

function isWithin(folder: string, path: string) {
	const rel = relative(folder, path);

	return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

// WARNING: compare physical paths only: a cwd spelled inside the worktree can be a link to a folder outside it.
function isInsideWorktree(worktreePath: string, cwd: string) {
	return isWithin(physicalPath(worktreePath), physicalPath(cwd));
}

function inheritedFolderWorktree() {
	const worktreePath = inheritedValue(FOLDER_WORKTREE_ENV);
	const records = inheritedValue(FOLDER_WORKTREE_RECORDS_ENV);

	return worktreePath && records ? ({ worktreePath, recordsFolder: records } satisfies FolderWorktree) : undefined;
}

export function folderWorktreeEnv(own: FolderWorktree | undefined, childCwd: string) {
	const inherited = inheritedFolderWorktree();
	const folder = own ?? (inherited && isInsideWorktree(inherited.worktreePath, childCwd) ? inherited : undefined);

	return {
		[FOLDER_WORKTREE_ENV]: folder?.worktreePath ?? "",
		[FOLDER_WORKTREE_RECORDS_ENV]: folder?.recordsFolder ?? "",
	};
}

export async function keepFolderWorktreeForContinuedChild(child: {
	name: string;
	cwd: string;
	parentClosePolicy: ParentClosePolicy;
}) {
	const folder = inheritedFolderWorktree();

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
