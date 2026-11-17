import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { resolveSubagentRuntimePaths } from "../../launch/runtime-paths.ts";
import { launchWorktreeRoot, type ProvisionedChildWorktree } from "../../launch/worktree-launch.ts";
import { readOwnProcessGroup } from "../../runtime/process-group-liveness.ts";
import { generateSubagentSessionFile, subagentSessionFileId } from "../../session/session-files.ts";
import type { SubagentParamsInput } from "../../types.ts";
import { handOverClaim } from "../../worktree/claim-handover.ts";
import { createChildWorktree, type CreatedWorktree, discardCreatedWorktree } from "../../worktree/create.ts";
import { ChildWorktreeError } from "../../worktree/errors.ts";
import {
	assertWorktreeRootOutsideCheckouts,
	type Checkout,
	childWorktreePath,
	describeCheckout,
	listProtectedRoots,
	listRepositoryCheckouts,
	pathForms,
	realpathOfNearestExisting,
	repositoryKey,
	shortChildId,
	vfAttemptBranchName,
} from "../../worktree/paths.ts";
import { acquireClaim, type Claim, recordsFolder, removeRecordsFolder } from "../../worktree/record.ts";
import { resolveHead, snapshotCheckout } from "../../worktree/snapshot.ts";
import { supervisorClaimant } from "../supervisor/attempt-worktrees.ts";
import type { VerifiedRunLaunchSnapshot } from "./attempt-types.ts";

/**
 * The parent's half of LLM-as-a-Verifier attempts on child worktrees: one
 * launch snapshot of the parent checkout, one child worktree per attempt on
 * `verifier/<title slug>-<run suffix>/attempt-<i>`, owned by the run.
 *
 * Claims: the parent takes each attempt's claim before `git worktree add`
 * and holds it until the supervisor process exists; then it hands the claim
 * over by replacing the claim's owner in one rename (`handOverClaim`). A
 * claim is therefore held at every moment from before the worktree exists
 * until the supervisor owns it, and the supervisor owns it until the run is
 * final, also after the parent exits.
 */

/**
 * The effective launch cwd and the session folder the launch planner
 * resolves for this agent (`prepareSubagentLaunch`): the agent's `cwd`
 * applies, and a parent without a session file uses the planner's fallback.
 */
export function resolveAttemptPaths(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults,
	parentCwd: string,
	parentSessionFile: string | null,
) {
	const parentSessionDir =
		parentSessionFile !== null ? dirname(parentSessionFile) : join(tmpdir(), "pi-subagents", "parentless");

	return resolveSubagentRuntimePaths(params, agentDefs, parentCwd, parentSessionDir);
}

/** Describe the checkout of the launch cwd. Fails naming the folder outside a repository or in one without commits. */
export async function describeAttemptSource(sourceCwd: string): Promise<Checkout> {
	const checkout = await describeCheckout(sourceCwd);

	await resolveHead(checkout);

	return checkout;
}

/** The run's one launch snapshot and the HEAD it was taken on. */
export interface AttemptLaunchSnapshot {
	launchSnapshot: VerifiedRunLaunchSnapshot;
	head: string;
}

/**
 * Take the run's one launch snapshot of `checkout`. Every attempt starts from
 * it; it never changes the parent's index or files. Fails when the worktree
 * root lies inside a checkout of the repository.
 */
export async function takeAttemptLaunchSnapshot(
	checkout: Checkout,
	root: string = launchWorktreeRoot(),
): Promise<AttemptLaunchSnapshot> {
	await assertWorktreeRootOutsideCheckouts(root, await listRepositoryCheckouts(checkout.topLevel));
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });

	return {
		launchSnapshot: {
			commit: snapshot.commit,
			commonDir: checkout.commonDir,
			worktreeRoot: root,
			relativeCwd: checkout.relativePath,
		},
		head: snapshot.head,
	};
}

/** One attempt's names, fixed before its launch is planned. */
export interface PlannedAttempt {
	/** 1-based attempt index. */
	index: number;
	/** The attempt's session file; its random id names the child. */
	sessionFile: string;
	childSessionId: string;
	childId: string;
	branch: string;
	/** Real path the worktree will have. */
	worktreePath: string;
	recordsFolder: string;
	/** The attempt's process cwd: `<worktree>/<relative cwd>`. */
	cwd: string;
}

/** The run as attempt names need it: its id and its launch title. */
export interface AttemptRunName {
	id: string;
	title: string;
}

/** Fix the names of attempt `index` of `run` from its pre-chosen session file. */
async function planAttempt(
	snapshot: VerifiedRunLaunchSnapshot,
	run: AttemptRunName,
	index: number,
	sessionFile: string,
): Promise<PlannedAttempt> {
	// The same derivation as a normal worktree child (src/launch/worktree-launch.ts).
	const childSessionId = subagentSessionFileId(sessionFile);
	const childId = shortChildId(childSessionId);
	const folder = childWorktreePath(snapshot.worktreeRoot, repositoryKey(snapshot.commonDir), childId);
	// createChildWorktree records the folder's real path; the attempt's cwd must be that path.
	const worktreePath = await realpathOfNearestExisting(folder);

	return {
		index,
		sessionFile,
		childSessionId,
		childId,
		branch: vfAttemptBranchName(run, index),
		worktreePath,
		recordsFolder: recordsFolder(snapshot.commonDir, childId),
		cwd: join(worktreePath, snapshot.relativeCwd),
	};
}

/**
 * The attempt's worktree as its launch receives it, so the attempt gets the
 * worktree child contract: the env that installs the
 * child's note, guard, and identity writer, the repository root that names
 * its artifacts, and the skills of the source cwd. The launch makes no
 * worktree of its own; `createAttemptWorktrees` makes this one.
 */
export function attemptWorktree(
	attempt: PlannedAttempt,
	snapshot: VerifiedRunLaunchSnapshot,
	parentRoot: string,
): ProvisionedChildWorktree {
	return {
		root: snapshot.worktreeRoot,
		worktreePath: attempt.worktreePath,
		parentRoot,
		recordsFolder: attempt.recordsFolder,
		branch: attempt.branch,
	};
}

/**
 * Fix every attempt's session file (in `sessionDir`, named as the planner
 * names one), child id, worktree, and branch before any launch is planned.
 */
export async function planAttempts(
	snapshot: VerifiedRunLaunchSnapshot,
	run: AttemptRunName,
	sessionDir: string,
	count: number,
): Promise<PlannedAttempt[]> {
	const attempts: PlannedAttempt[] = [];

	for (let index = 1; index <= count; index += 1) {
		// oxlint-disable-next-line no-await-in-loop -- in index order; each resolves one path.
		attempts.push(await planAttempt(snapshot, run, index, generateSubagentSessionFile(sessionDir)));
	}

	return attempts;
}

/** An attempt whose worktree exists, under a claim this process still holds. */
export interface ProvisionedAttempt {
	plan: PlannedAttempt;
	claim: Claim;
	created: CreatedWorktree;
}

export interface CreateAttemptsInput {
	checkout: Checkout;
	snapshot: VerifiedRunLaunchSnapshot;
	attempts: readonly PlannedAttempt[];
	agent: string;
	owner: { runId: string; runDir: string };
	/** The parent's session id, named in its claims until the hand-over. */
	sessionId: string;
}

/** End the claim of an attempt whose creation failed: the records folder goes, unless the rollback kept something. */
async function endClaimOfFailedCreation(claim: Claim, cause: Error): Promise<void> {
	const keepsRecords = cause instanceof ChildWorktreeError && cause.code === "rollback-incomplete";

	await (keepsRecords ? claim.release() : removeRecordsFolder(claim.folder));
}

async function createAttempt(input: CreateAttemptsInput, plan: PlannedAttempt, claim: Claim, protectedRoots: string[]) {
	try {
		return await createChildWorktree({
			checkout: input.checkout,
			snapshotCommit: input.snapshot.commit,
			root: input.snapshot.worktreeRoot,
			childId: plan.childId,
			agent: input.agent,
			branch: plan.branch,
			record: {
				childSessionId: plan.childSessionId,
				childId: plan.childId,
				agent: input.agent,
				parentRoot: input.checkout.topLevel,
				relativeCwd: input.snapshot.relativeCwd,
				owner: { kind: "vf-run", runId: input.owner.runId, runDir: input.owner.runDir },
			},
			protectedRoots,
		});
	} catch (error) {
		await endClaimOfFailedCreation(claim, error instanceof Error ? error : new Error(String(error)));
		throw error;
	}
}

/**
 * Claim and create every attempt's worktree from the launch snapshot, each
 * record owned by the run. When one fails, the attempts already made are
 * discarded (their children never started) and the error is rethrown.
 */
export async function createAttemptWorktrees(input: CreateAttemptsInput): Promise<ProvisionedAttempt[]> {
	const claimant = { pid: process.pid, pgid: await readOwnProcessGroup(), sessionId: input.sessionId };

	// Protected roots: every checkout of the repository plus the root of all child worktrees.
	const protectedRoots = [
		...(await listProtectedRoots(input.checkout.topLevel)),
		...(await pathForms(input.snapshot.worktreeRoot)),
	];

	const provisioned: ProvisionedAttempt[] = [];

	try {
		for (const plan of input.attempts) {
			// Sequential on purpose: Git registers one worktree at a time, and a failure stops the rest.
			// oxlint-disable-next-line no-await-in-loop
			const claim = await acquireClaim(plan.recordsFolder, claimant);
			// oxlint-disable-next-line no-await-in-loop
			const created = await createAttempt(input, plan, claim, protectedRoots);

			provisioned.push({ plan, claim, created });

			if (created.worktreePath !== plan.worktreePath) {
				throw new Error(
					`attempt w${plan.index} was planned at ${plan.worktreePath} but its worktree was created at ${created.worktreePath}`,
				);
			}

			// A launch cwd that holds only ignored or no files has no folder in the snapshot.
			// oxlint-disable-next-line no-await-in-loop
			await mkdir(plan.cwd, { recursive: true });
		}
	} catch (error) {
		await discardAttemptWorktrees(provisioned, error instanceof Error ? error : new Error(String(error)));
	}

	return provisioned;
}

/**
 * Discard attempts whose children never started, then rethrow `cause`: each
 * worktree, its branch, and its records folder go (`discardCreatedWorktree`),
 * or, when something stays, only the claim is given up and the error names it.
 */
export async function discardAttemptWorktrees(
	provisioned: readonly ProvisionedAttempt[],
	cause: Error,
): Promise<never> {
	const failures: string[] = [];

	for (const attempt of provisioned) {
		try {
			// Sequential on purpose: one Git removal at a time keeps the failure list ordered.
			// oxlint-disable-next-line no-await-in-loop
			await discardCreatedWorktree(attempt.created);
			// oxlint-disable-next-line no-await-in-loop
			await removeRecordsFolder(attempt.claim.folder);
		} catch (error) {
			failures.push((error instanceof Error ? error : new Error(String(error))).message);
			// oxlint-disable-next-line no-await-in-loop
			await attempt.claim.release();
		}
	}

	if (failures.length === 0) throw cause;

	throw new Error(`${cause.message}; discarding the attempt worktrees also failed: ${failures.join("; ")}`, {
		cause,
	});
}

/**
 * Give every attempt's claim to the supervisor process `supervisorPid` (it
 * leads its own process group, because it is spawned detached). The claims
 * stay held during the hand-over.
 */
export async function handOverAttemptClaims(
	provisioned: readonly ProvisionedAttempt[],
	runId: string,
	supervisorPid: number,
): Promise<void> {
	for (const attempt of provisioned) {
		// Sequential on purpose: each claim is a separate folder, and a failure stops the rest.
		// oxlint-disable-next-line no-await-in-loop
		await handOverClaim(attempt.claim, supervisorClaimant(runId, supervisorPid, supervisorPid));
	}
}
