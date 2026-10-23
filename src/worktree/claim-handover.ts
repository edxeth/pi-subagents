import { join } from "node:path";
import {
	CLAIM_DIR,
	type Claim,
	type Claimant,
	type ClaimOwner,
	OWNER_FILE,
	readClaimOwner,
	releaseClaim,
} from "./record.ts";
import { newNonce, replaceFile } from "./record-files.ts";

/**
 * Hand-over of a held claim to another live process (plan decisions 6 and
 * 16). An LLM-as-a-Verifier parent creates the attempt worktrees under its own
 * claims and then gives each claim to the detached supervisor, which owns it
 * for the rest of the run. The claim folder stays in place the whole time:
 * only its `owner.json` is replaced, in one rename, so a reader sees the old or
 * the new holder and never a moment without a claim. No Pi imports: the
 * detached verifier supervisor loads this module.
 */

function isProcessNumber(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}

/**
 * Give the claim this process holds to `to`. Fails, changing nothing, when the
 * claim is no longer `claim` (released, or taken over after this process was
 * judged gone). After the call `claim.release()` fails: the claim is `to`'s.
 */
export async function handOverClaim(claim: Claim, to: Claimant): Promise<ClaimOwner> {
	const claimPath = join(claim.folder, CLAIM_DIR);

	if (!isProcessNumber(to.pid) || !isProcessNumber(to.pgid) || to.sessionId === "") {
		throw new Error(
			`cannot hand over the claim ${claimPath}: the new holder ${JSON.stringify(to)} needs a positive integer PID and process group and a session id`,
		);
	}

	const holder = await readClaimOwner(claim.folder);

	if (holder?.nonce !== claim.owner.nonce) {
		const now = holder ? `it now belongs to session ${holder.sessionId} (PID ${holder.pid})` : "it no longer exists";

		throw new Error(`cannot hand over the claim ${claimPath} of session ${claim.owner.sessionId}: ${now}`);
	}

	// The holder is this live process, so nobody can take the claim over between the check and the rename.
	const owner: ClaimOwner = { pid: to.pid, pgid: to.pgid, sessionId: to.sessionId, nonce: newNonce() };

	await replaceFile(join(claimPath, OWNER_FILE), `${JSON.stringify(owner)}\n`);

	return owner;
}

/**
 * The claim of `folder` when `claimant` already holds it (the same PID and
 * process group, as after a hand-over), else undefined. Fails like
 * `acquireClaim` on a claim that cannot be read.
 */
export async function adoptClaim(folder: string, claimant: Claimant): Promise<Claim | undefined> {
	const holder = await readClaimOwner(folder);

	if (holder === undefined || holder.pid !== claimant.pid || holder.pgid !== claimant.pgid) return undefined;

	let releasing: Promise<void> | undefined;

	return {
		folder,
		owner: holder,
		release: () => {
			releasing ??= releaseClaim(folder, holder);

			return releasing;
		},
	};
}
