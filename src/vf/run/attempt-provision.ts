import { mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDefaults } from "../../agents/definitions.ts";
import { resolveSubagentRuntimePaths } from "../../launch/process/runtime-paths.ts";
import type { ProvisionedChildWorktree } from "../../worktree/lifecycle/worktree-launch.ts";
import { generateSubagentSessionFile, subagentSessionFileId } from "../../session/session-files.ts";
import type { SubagentParamsInput } from "../../types.ts";
import {
	type ClaimedWorktree,
	createClaimedWorktree,
	discardClaimedWorktree,
} from "../../worktree/claimed-worktree.ts";
import { recordsFolder } from "../../worktree/record-files.ts";
import {
	assertWorktreeRootOutsideCheckouts,
	type Checkout,
	childWorktreePath,
	describeCheckout,
	launchWorktreeRoot,
	listRepositoryCheckouts,
	realpathOfNearestExisting,
	repositoryKey,
	shortChildId,
	vfAttemptBranchName,
} from "../../worktree/paths.ts";
import { resolveHead, snapshotCheckout } from "../../worktree/snapshot.ts";
import type { VerifiedRunLaunchSnapshot } from "./types.ts";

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

export async function describeAttemptSource(sourceCwd: string) {
	const checkout = await describeCheckout(sourceCwd);

	await resolveHead(checkout);

	return checkout;
}

export interface AttemptLaunchSnapshot {
	launchSnapshot: VerifiedRunLaunchSnapshot;
	head: string;
}

export async function takeAttemptLaunchSnapshot(checkout: Checkout, root: string = launchWorktreeRoot()) {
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
	} satisfies AttemptLaunchSnapshot;
}

export interface PlannedAttempt {
	index: number;
	sessionFile: string;
	childSessionId: string;
	childId: string;
	branch: string;
	worktreePath: string;
	recordsFolder: string;
	cwd: string;
}

export interface AttemptRunName {
	id: string;
	title: string;
}

async function planAttempt(
	snapshot: VerifiedRunLaunchSnapshot,
	run: AttemptRunName,
	index: number,
	sessionFile: string,
) {
	const childSessionId = subagentSessionFileId(sessionFile);
	const childId = shortChildId(childSessionId);
	const folder = childWorktreePath(snapshot.worktreeRoot, repositoryKey(snapshot.commonDir), childId);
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
	} satisfies PlannedAttempt;
}

export function attemptWorktree(attempt: PlannedAttempt, snapshot: VerifiedRunLaunchSnapshot, parentRoot: string) {
	return {
		root: snapshot.worktreeRoot,
		worktreePath: attempt.worktreePath,
		parentRoot,
		recordsFolder: attempt.recordsFolder,
		branch: attempt.branch,
	} satisfies ProvisionedChildWorktree;
}

export async function planAttempts(
	snapshot: VerifiedRunLaunchSnapshot,
	run: AttemptRunName,
	sessionDir: string,
	count: number,
) {
	const attempts: PlannedAttempt[] = [];

	for (let index = 1; index <= count; index += 1) {
		// oxlint-disable-next-line no-await-in-loop -- in index order; each resolves one path.
		attempts.push(await planAttempt(snapshot, run, index, generateSubagentSessionFile(sessionDir)));
	}

	return attempts;
}

export interface ProvisionedAttempt extends ClaimedWorktree {
	plan: PlannedAttempt;
}

export interface CreateAttemptsInput {
	checkout: Checkout;
	snapshot: VerifiedRunLaunchSnapshot;
	attempts: readonly PlannedAttempt[];
	agent: string;
	owner: { runId: string; runDir: string };
	sessionId: string;
}

export async function createAttemptWorktrees(input: CreateAttemptsInput) {
	const { checkout, snapshot, agent, owner, sessionId } = input;
	const provisioned: ProvisionedAttempt[] = [];

	try {
		for (const plan of input.attempts) {
			// oxlint-disable-next-line no-await-in-loop -- sequential: Git registers one worktree at a time, and a failure stops the rest.
			const { claim, created } = await createClaimedWorktree(
				{
					checkout,
					snapshotCommit: snapshot.commit,
					root: snapshot.worktreeRoot,
					relativeCwd: snapshot.relativeCwd,
					childSessionId: plan.childSessionId,
					childId: plan.childId,
					agent,
					branch: plan.branch,
					owner: { kind: "vf-run", ...owner },
				},
				sessionId,
			);

			provisioned.push({ plan, claim, created });

			if (created.worktreePath !== plan.worktreePath) {
				throw new Error(
					`attempt w${plan.index} was planned at ${plan.worktreePath} but its worktree was created at ${created.worktreePath}`,
				);
			}

			// oxlint-disable-next-line no-await-in-loop -- sequential per attempt; the snapshot has no folder for a launch cwd holding only ignored files.
			await mkdir(plan.cwd, { recursive: true });
		}
	} catch (error) {
		await discardAttemptsAndThrow(provisioned, error instanceof Error ? error : new Error(String(error)));
	}

	return provisioned;
}

export const discardAttemptsAndThrow = async (provisioned: readonly ProvisionedAttempt[], cause: Error) => {
	const failures: string[] = [];

	for (const attempt of provisioned) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- sequential: one Git removal at a time keeps the failure list ordered.
			await discardClaimedWorktree(attempt);
		} catch (error) {
			failures.push((error instanceof Error ? error : new Error(String(error))).message);
		}
	}

	if (failures.length === 0) throw cause;

	throw new Error(`${cause.message}; discarding the attempt worktrees also failed: ${failures.join("; ")}`, {
		cause,
	});
};
