import { setTimeout as sleep } from "node:timers/promises";
import { readOwnProcessGroup } from "../../process/process-table.ts";
import { acquireClaim, adoptClaim, type Claim, type Claimant, handOverClaim } from "../../worktree/claim.ts";
import { ChildWorktreeError } from "../../worktree/errors.ts";
import { requireRecordsFolder, type VerifiedRunManifest } from "./types.ts";

const CLAIM_POLL_MS = 100;

export function supervisorClaimant(runId: string, pid: number, pgid: number) {
	return { pid, pgid, sessionId: `vf-supervisor-${runId}` } satisfies Claimant;
}

export async function handOverAttemptClaims(claims: readonly Claim[], runId: string, supervisorPid: number) {
	for (const claim of claims) {
		// WARNING: the supervisor is spawned detached, so its PID is its process group too.
		// oxlint-disable-next-line no-await-in-loop -- sequential: each claim is its own folder, and a failure stops the rest.
		await handOverClaim(claim, supervisorClaimant(runId, supervisorPid, supervisorPid));
	}
}

async function ownClaim(folder: string, me: Claimant, deadline: number) {
	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- sequential: each round acts on what the previous one saw.
		const adopted = await adoptClaim(folder, me);

		if (adopted) return adopted;

		try {
			// oxlint-disable-next-line no-await-in-loop -- sequential: each round acts on what the previous one saw.
			return await acquireClaim(folder, me);
		} catch (error) {
			const held = error instanceof ChildWorktreeError && error.code === "claim-held";

			if (!held || Date.now() > deadline) throw error;
		}

		// oxlint-disable-next-line no-await-in-loop -- sequential: each round acts on what the previous one saw.
		await sleep(CLAIM_POLL_MS);
	}
}

export async function ownAttemptClaims(manifest: VerifiedRunManifest, claims: Map<number, Claim>, timeoutMs: number) {
	const me = supervisorClaimant(manifest.runId, process.pid, await readOwnProcessGroup());
	const deadline = Date.now() + timeoutMs;

	for (const spec of manifest.request.candidates) {
		if (claims.has(spec.index)) continue;

		// oxlint-disable-next-line no-await-in-loop -- sequential: one claim at a time, in attempt order.
		claims.set(spec.index, await ownClaim(requireRecordsFolder(manifest, spec), me, deadline));
	}
}

export async function releaseAttemptClaims(claims: Map<number, Claim>) {
	const failures: string[] = [];

	for (const [index, claim] of claims) {
		try {
			// oxlint-disable-next-line no-await-in-loop -- one folder at a time keeps the failure list ordered.
			await claim.release();
		} catch (error) {
			failures.push(`attempt w${index}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	claims.clear();

	return failures;
}
