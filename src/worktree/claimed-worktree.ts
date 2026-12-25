import { acquireClaim, type Claim, ownClaimant } from "./claim.ts";
import {
	createChildWorktree,
	type CreatedWorktree,
	type CreateWorktreeInput,
	discardCreatedWorktree,
} from "./create.ts";
import { ChildWorktreeError, failureAfterCleanup } from "./errors.ts";
import { recordsFolder } from "./record-files.ts";
import { removeRecordsFolder } from "./records-removal.ts";

export interface ClaimedWorktree {
	claim: Claim;
	created: CreatedWorktree;
}

export async function createClaimedWorktree(input: CreateWorktreeInput, sessionId: string) {
	const claim = await acquireClaim(
		recordsFolder(input.checkout.commonDir, input.childId),
		await ownClaimant(sessionId),
	);

	try {
		return { claim, created: await createChildWorktree(input) } satisfies ClaimedWorktree;
	} catch (error) {
		const cause = error instanceof Error ? error : new Error(String(error));
		const keepsRecords = cause instanceof ChildWorktreeError && cause.code === "rollback-incomplete";

		throw await failureAfterCleanup(cause, "cleaning up the child worktree", () =>
			keepsRecords ? claim.release() : removeRecordsFolder(claim.folder),
		);
	}
}

export async function discardClaimedWorktree({ claim, created }: ClaimedWorktree) {
	try {
		await discardCreatedWorktree(created);
		await removeRecordsFolder(claim.folder);
	} catch (error) {
		await claim.release();
		throw error;
	}
}
