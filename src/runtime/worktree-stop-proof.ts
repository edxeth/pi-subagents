import type { RunningChildWorktree, RunningSubagent, SubagentResult } from "../types.ts";
import { isProcessProvenGone, type ProcessIdentity } from "../worktree/liveness.ts";
import { readChildIdentity, removeChildIdentity } from "../worktree/record.ts";

export interface StopProofOptions {
	isGone?: (identity: ProcessIdentity) => Promise<boolean>;
	proofGraceMs?: number;
}

const PROOF_GRACE_MS = 2000;

const PROOF_POLL_MS = 100;

type StopProof = { proven: true } | { proven: false; reason: string };

function sleep(ms: number) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function stopIdentities(running: RunningSubagent, worktree: RunningChildWorktree) {
	const identities: ProcessIdentity[] = [];
	const recorded = await readChildIdentity(worktree.recordsFolder);

	if (recorded) identities.push(recorded);

	const spawned = running.childProcess?.pid;

	if (spawned !== undefined && !identities.some((identity) => identity.pid === spawned && identity.pgid === spawned)) {
		identities.push({ pid: spawned, pgid: spawned });
	}

	return identities;
}

async function allGone(identities: readonly ProcessIdentity[], isGone: StopProofOptions["isGone"]) {
	const probe = isGone ?? ((identity: ProcessIdentity) => isProcessProvenGone(identity));
	const answers = await Promise.all(identities.map((identity) => probe(identity)));

	return answers.every(Boolean);
}

export async function proveStopped(
	running: RunningSubagent,
	worktree: RunningChildWorktree,
	result: Pick<SubagentResult, "timeoutKillFailed">,
	options: StopProofOptions,
) {
	if (result.timeoutKillFailed === true || running.timeoutKillFailed === true) {
		return {
			proven: false,
			reason: "the runtime could not confirm that its kill stopped the child",
		} satisfies StopProof;
	}

	if (running.stopUnprovenReason) return { proven: false, reason: running.stopUnprovenReason } satisfies StopProof;

	const identities = await stopIdentities(running, worktree);

	if (identities.length === 0) {
		return {
			proven: false,
			reason:
				"the child never recorded its process identity (child.json is missing) and the parent did not spawn it, so no proof of stop exists",
		} satisfies StopProof;
	}

	const deadline = Date.now() + (options.proofGraceMs ?? PROOF_GRACE_MS);

	// oxlint-disable-next-line no-await-in-loop -- each probe must follow the previous one
	while (!(await allGone(identities, options.isGone))) {
		if (Date.now() >= deadline) {
			const named = identities.map((identity) => `PID ${identity.pid} / process group ${identity.pgid}`).join(", ");

			return {
				proven: false,
				reason: `a process or group member still runs or cannot be proven gone (${named})`,
			} satisfies StopProof;
		}

		// oxlint-disable-next-line no-await-in-loop
		await sleep(PROOF_POLL_MS);
	}

	return { proven: true } satisfies StopProof;
}

export async function clearStoppedGeneration(
	running: RunningSubagent,
	worktree: RunningChildWorktree,
	options: StopProofOptions = {},
) {
	const proof = await proveStopped(running, worktree, { timeoutKillFailed: running.timeoutKillFailed }, options);

	if (proof.proven) await removeChildIdentity(worktree.recordsFolder);

	return proof;
}
