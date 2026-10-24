import type { RunningChildWorktree, RunningSubagent, SubagentResult } from "../types.ts";
import { isProcessProvenGone, type ProcessIdentity } from "../worktree/liveness.ts";
import { readChildIdentity, removeChildIdentity } from "../worktree/record.ts";

/** Proof that a worktree child stopped (plan decision 7), before its run end may capture. */

export interface StopProofOptions {
	/** Whether a process identity is proven gone. Default: `isProcessProvenGone` (decision 7). */
	isGone?: (identity: ProcessIdentity) => Promise<boolean>;
	/** How long the run end waits for proof after the child's exit. Default: {@link PROOF_GRACE_MS}. */
	proofGraceMs?: number;
}

/** Processes a child started can take a moment to exit after it; proof is awaited this long before the stop counts as unproven. */
const PROOF_GRACE_MS = 2000;

const PROOF_POLL_MS = 100;

export type StopProof = { proven: true } | { proven: false; reason: string };

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The identities whose end proves the child stopped: the one the child
 * recorded in `child.json`, and the process the parent spawned itself (a
 * background child is spawned detached, so its PID is its process group).
 */
async function stopIdentities(running: RunningSubagent, worktree: RunningChildWorktree): Promise<ProcessIdentity[]> {
	const identities: ProcessIdentity[] = [];
	const recorded = await readChildIdentity(worktree.recordsFolder);

	if (recorded) identities.push(recorded);

	const spawned = running.childProcess?.pid;

	if (spawned !== undefined && !identities.some((identity) => identity.pid === spawned && identity.pgid === spawned)) {
		identities.push({ pid: spawned, pgid: spawned });
	}

	return identities;
}

async function allGone(identities: readonly ProcessIdentity[], isGone: StopProofOptions["isGone"]): Promise<boolean> {
	const probe = isGone ?? ((identity: ProcessIdentity) => isProcessProvenGone(identity));
	const answers = await Promise.all(identities.map((identity) => probe(identity)));

	return answers.every(Boolean);
}

/** Decision 7, after what the watcher already knows: an unconfirmed kill or a failed pane close is never proof. */
export async function proveStopped(
	running: RunningSubagent,
	worktree: RunningChildWorktree,
	result: Pick<SubagentResult, "timeoutKillFailed">,
	options: StopProofOptions,
): Promise<StopProof> {
	if (result.timeoutKillFailed === true || running.timeoutKillFailed === true) {
		return { proven: false, reason: "the runtime could not confirm that its kill stopped the child" };
	}

	if (running.stopUnprovenReason) return { proven: false, reason: running.stopUnprovenReason };

	const identities = await stopIdentities(running, worktree);

	if (identities.length === 0) {
		return {
			proven: false,
			reason:
				"the child never recorded its process identity (child.json is missing) and the parent did not spawn it, so no proof of stop exists",
		};
	}

	const deadline = Date.now() + (options.proofGraceMs ?? PROOF_GRACE_MS);

	// Each probe must follow the previous one: the answer can only turn from "not proven" to "gone".
	// oxlint-disable-next-line no-await-in-loop
	while (!(await allGone(identities, options.isGone))) {
		if (Date.now() >= deadline) {
			const named = identities.map((identity) => `PID ${identity.pid} / process group ${identity.pgid}`).join(", ");

			return { proven: false, reason: `a process or group member still runs or cannot be proven gone (${named})` };
		}

		// oxlint-disable-next-line no-await-in-loop
		await sleep(PROOF_POLL_MS);
	}

	return { proven: true };
}

/**
 * Before the claim holder starts a replacement generation in the same
 * worktree (the timeout restart): the generation that ran must be proven
 * stopped by the run end's rule. Only then is its `child.json` removed, so
 * until the replacement writes its own identity the folder counts as not
 * proven stopped and no sweep takes it. When the proof fails, nothing is
 * touched and the caller must not start the replacement: a kept identity
 * would let a sweep, once the old process exits, prove the wrong generation
 * gone and remove the replacement's folder.
 */
export async function clearStoppedGeneration(
	running: RunningSubagent,
	worktree: RunningChildWorktree,
	options: StopProofOptions = {},
): Promise<StopProof> {
	const proof = await proveStopped(running, worktree, { timeoutKillFailed: running.timeoutKillFailed }, options);

	if (proof.proven) await removeChildIdentity(worktree.recordsFolder);

	return proof;
}
