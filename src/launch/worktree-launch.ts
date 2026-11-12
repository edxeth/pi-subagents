import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import { readOwnProcessGroup } from "../runtime/process-group-liveness.ts";
import {
	type PersistedWorktreeLaunchMetadata,
	type ResumeMode,
	subagentSessionFileId,
} from "../session/session-files.ts";
import type { RunningChildWorktree, SubagentParamsInput, WorktreeFallback } from "../types.ts";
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
import { acquireClaim, type Claim, recordsFolder, removeRecordsFolder } from "../worktree/record.ts";
import { resolveHead, snapshotCheckout } from "../worktree/snapshot.ts";
import { resolveSubagentWorktree } from "./policy.ts";
import {
	getApprovalLaunchArgs,
	getFlagsLaunchArgs,
	getPreparedSkillLaunchArgs,
	type PreparedSubagentLaunch,
	type SubagentLaunchContext,
} from "./prep.ts";
import { buildSourceSkillLaunchArgs } from "./skills.ts";

/**
 * The launch step that puts a child in its own child worktree (README
 * "Child worktrees"). It runs after the launch blueprint is resolved against
 * the source cwd and before the child session is seeded:
 * the child's process cwd and session-header cwd become
 * `<worktree>/<relative cwd>` through the `forcedCwd` path, while definitions,
 * skills, capabilities, and session paths stay resolved from the source cwd.
 *
 * The child id is the short form of the random id in the child's session file
 * name (`subagentSessionFileId`): the worktree must exist before the session
 * header is written, and resume can recompute the id from the same name.
 *
 * The record stays in state `launching` once the child starts; the run-end
 * work owns the later states. The parent holds the claim from before
 * `git worktree add` while the child runs; a launch that fails before its
 * child starts removes the worktree, the branch, and the records folder.
 */

/** The worktree root every nested child uses: resolved once by the top-level session. */
const ROOT_ENV = "PI_SUBAGENT_WORKTREE_ROOT";

/** The child's own worktree (real path). */
const PATH_ENV = "PI_SUBAGENT_WORKTREE_PATH";

/** Top-level folder of the parent checkout the child hands back to. */
const PARENT_ROOT_ENV = "PI_SUBAGENT_WORKTREE_PARENT_ROOT";

/** The child's records folder (`<common dir>/pi-subagents/<child id>`). */
const RECORDS_ENV = "PI_SUBAGENT_WORKTREE_RECORDS";

const BRANCH_ENV = "PI_SUBAGENT_WORKTREE_BRANCH";

/** The top-level session's repository root, inherited unchanged down a nested chain; names artifacts. */
const REPOSITORY_ROOT_ENV = "PI_SUBAGENT_REPOSITORY_ROOT";

export interface LaunchedChildWorktree {
	/** The claim on the records folder, held by this process until the run ends. */
	claim: Claim;
	created: CreatedWorktree;
	/** The child's process and session-header cwd: `<worktree>/<relative cwd>`. */
	childCwd: string;
	metadata: PersistedWorktreeLaunchMetadata;
	/** The internal env the child receives. */
	env: Record<string, string>;
}

/** An inherited internal value; blank counts as absent, because a non-worktree child receives blank per-child values. */
function inheritedValue(name: string): string | undefined {
	const value = process.env[name]?.trim();

	return value ? value : undefined;
}

/** The inherited repository root of a nested child, else the top-level folder of the checkout a child is made from; artifacts are filed under its name. */
function launchRepositoryRoot(parentRoot: string): string {
	return inheritedValue(REPOSITORY_ROOT_ENV) ?? parentRoot;
}

/** The inherited root of a nested child, else the root this top-level session resolves. */
export function launchWorktreeRoot(): string {
	return resolve(inheritedValue(ROOT_ENV) ?? resolveWorktreeRoot(process.env));
}

/** Where a launch runs its child: in a new child worktree, in its source folder after a fallback, or in its source folder because it never tried. */
export interface ChildWorktreePlacement {
	worktree: LaunchedChildWorktree | undefined;
	fallback: WorktreeFallback | undefined;
}

/** The cases where no child worktree can exist; every other failure fails the launch. */
const FALLBACK_REASONS: Partial<Record<ChildWorktreeErrorCode, string>> = {
	"not-a-repository": "it is not inside a Git repository",
	"no-commits": "its current branch has no commits yet",
};

const NO_SESSION_FILE_REASON = "this session has no session file";

/** The checkout of the child's source cwd, or the fallback when no worktree can exist there. */
async function describeLaunchCheckout(
	sourceCwd: string,
): Promise<{ checkout: Checkout } | { fallback: WorktreeFallback }> {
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

/** Run `cleanup` after `cause` and rethrow `cause`, naming a cleanup failure too. */
async function failAfterCleanup(cause: Error, cleanup: () => Promise<void>): Promise<never> {
	try {
		await cleanup();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		// The message keeps the launch failure; the cause is the cleanup failure it hid.
		throw new Error(`${cause.message}; cleaning up the child worktree also failed: ${failure}`, { cause: error });
	}

	throw cause;
}

/** End the claim of a launch that made no worktree, or whose worktree is gone: the records folder goes with it. */
async function endClaimOfFailedCreation(claim: Claim, cause: Error): Promise<never> {
	// A creation that could not remove everything keeps its record next to what stays.
	const keepsRecords = cause instanceof ChildWorktreeError && cause.code === "rollback-incomplete";

	return failAfterCleanup(cause, () => (keepsRecords ? claim.release() : removeRecordsFolder(claim.folder)));
}

/**
 * Create the child worktree a launch asks for. The child runs in its source
 * cwd without one when no worktree is requested or an internal launch places
 * the child itself (`forcedCwd`, verified fan-out attempts), and with a
 * fallback when no worktree can exist: outside a repository, without commits,
 * or without a parent session file to own it. Every other failure fails the
 * launch.
 */
export async function prepareChildWorktree(
	params: Pick<SubagentParamsInput, "agent" | "forcedCwd">,
	prepared: PreparedSubagentLaunch,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
): Promise<ChildWorktreePlacement> {
	if (!resolveSubagentWorktree(prepared.agentDefs) || params.forcedCwd)
		return { worktree: undefined, fallback: undefined };

	const sourceCwd = prepared.runtimePaths.targetCwdForSession;
	const parentSessionFile = prepared.sessionFile;

	// No session can own the worktree's records and handoff deliveries.
	if (!parentSessionFile)
		return { worktree: undefined, fallback: { folder: sourceCwd, reason: NO_SESSION_FILE_REASON } };

	const located = await describeLaunchCheckout(sourceCwd);

	if ("fallback" in located) return { worktree: undefined, fallback: located.fallback };

	return {
		worktree: await createLaunchWorktree(params, prepared, ctx, located.checkout, parentSessionFile),
		fallback: undefined,
	};
}

/** Create the child worktree of a launch in `checkout`, owned by the parent session file. */
async function createLaunchWorktree(
	params: Pick<SubagentParamsInput, "agent">,
	prepared: PreparedSubagentLaunch,
	ctx: Pick<SubagentLaunchContext, "sessionManager">,
	checkout: Checkout,
	parentSessionFile: string,
): Promise<LaunchedChildWorktree> {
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
		// Protected roots: every checkout of the repository plus the root of all child worktrees.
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
		return endClaimOfFailedCreation(claim, error instanceof Error ? error : new Error(String(error)));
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

	// A source cwd that holds only ignored or no files has no folder in the snapshot.
	return runDiscardingOnFailure(worktree, async () => {
		await mkdir(worktree.childCwd, { recursive: true });

		return worktree;
	});
}

/**
 * The internal env of a worktree child, built from its persisted launch
 * metadata: the launch, the resume, and the timeout restart give the child
 * the same values.
 */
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

/**
 * A child worktree its caller makes and claims itself (a verified fan-out
 * attempt), at paths fixed before the launch is planned.
 * The launch places the child in it through `forcedCwd` and creates nothing;
 * the child gets the same worktree contract as a child whose worktree the
 * launch made.
 */
export interface ProvisionedChildWorktree {
	/** The folder that holds every child worktree. */
	root: string;
	/** The worktree (real path). */
	worktreePath: string;
	/** Top-level folder of the parent checkout the child hands back to. */
	parentRoot: string;
	recordsFolder: string;
	branch: string;
}

/** The internal env of a child in a provisioned worktree; the repository root follows the launch rule (`launchRepositoryRoot`). */
export function provisionedChildWorktreeEnv(worktree: ProvisionedChildWorktree) {
	return persistedChildWorktreeEnv({ ...worktree, repositoryRoot: launchRepositoryRoot(worktree.parentRoot) });
}

/** Remove a created worktree whose child never started, then its records folder and claim. */
async function discardLaunchedWorktree(worktree: LaunchedChildWorktree): Promise<void> {
	try {
		await discardCreatedWorktree(worktree.created);
	} catch (error) {
		// Something stays with its record; give up only the claim.
		await worktree.claim.release();
		throw error;
	}

	await removeRecordsFolder(worktree.claim.folder);
}

/** A launch step that failed after its child may have started: nothing proves the child never ran. */
export class ChildMayHaveStartedError extends Error {}

/**
 * Run a launch step after the worktree exists. When it fails, the child never started, so its worktree is discarded;
 * a step that fails with ChildMayHaveStartedError keeps the worktree, branch, records and claim, as an unconfirmed
 * start does, and its error says so.
 */
export async function runDiscardingOnFailure<T>(
	worktree: LaunchedChildWorktree | undefined,
	step: () => Promise<T>,
): Promise<T> {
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

		return failAfterCleanup(error instanceof Error ? error : new Error(String(error)), () =>
			discardLaunchedWorktree(worktree),
		);
	}
}

/**
 * The internal worktree env of a child. A worktree child gets its own values;
 * every other child gets the root (so its own worktree children use the same
 * one) and blank per-child values, so it never acts on the worktree of the
 * parent it inherited them from. An inherited repository root passes on
 * unchanged. The caller applies this env last, after frontmatter
 * `env` and `launchEnv`; `deny-env` filters only the parent env below it, so
 * neither can replace or drop these values.
 */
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

/**
 * Whether the child trusts project-local files: its approval flag, unless
 * frontmatter `flags` (passed after it) set another. Pi's own parser reads
 * them, so a flag-looking option value (`--system-prompt "--approve"`) or a
 * word after `--` is not taken for an approval.
 */
function childTrustsProject(prepared: PreparedSubagentLaunch, mode: ResumeMode): boolean {
	const args = [...getApprovalLaunchArgs(prepared.agentDefs, mode), ...getFlagsLaunchArgs(prepared.agentDefs?.flags)];

	return parseArgs(args).projectTrustOverride === true;
}

/**
 * The skill args of a child. A child without a worktree keeps the plan's args
 * unchanged. A worktree child runs in its worktree, where Pi would discover
 * project skills from the worktree instead of the source cwd (an ignored
 * `.pi/skills` folder exists only in the source); it gets the skills Pi
 * would discover at the source cwd under the same project trust.
 */
export async function childSkillLaunchArgs(
	worktree: LaunchedChildWorktree | ProvisionedChildWorktree | undefined,
	prepared: PreparedSubagentLaunch,
	mode: ResumeMode,
	parentCwd: string,
): Promise<string[]> {
	if (!worktree) return getPreparedSkillLaunchArgs(prepared);

	return buildSourceSkillLaunchArgs(prepared.skillLaunchPlan, {
		cwd: prepared.runtimePaths.effectiveCwd ?? parentCwd,
		agentDir: prepared.runtimePaths.effectiveAgentConfigDir,
		extensionSpecs: prepared.effectiveExtensions,
		projectTrusted: childTrustsProject(prepared, mode),
	});
}

/** What the running-child registry keeps of a worktree launch. */
export function runningChildWorktree(worktree: LaunchedChildWorktree | undefined): RunningChildWorktree | undefined {
	if (!worktree) return undefined;

	return {
		claim: worktree.claim,
		record: worktree.created.record,
		recordsFolder: worktree.created.recordsFolder,
		commonDir: worktree.metadata.commonDir,
	};
}
