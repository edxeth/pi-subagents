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

function isProcessNumber(value: number) {
	return Number.isInteger(value) && value > 0;
}

export async function handOverClaim(claim: Claim, to: Claimant) {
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

	const owner: ClaimOwner = { pid: to.pid, pgid: to.pgid, sessionId: to.sessionId, nonce: newNonce() };

	await replaceFile(join(claimPath, OWNER_FILE), `${JSON.stringify(owner)}\n`);

	return owner;
}

export async function adoptClaim(folder: string, claimant: Claimant) {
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
	} satisfies Claim;
}
