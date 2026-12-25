import { readOwnProcessGroup } from "../../process/process-table.ts";
import { createChildWorktree } from "../create.ts";
import { type Checkout, listProtectedRoots, pathForms } from "../paths.ts";
import type { Claimant } from "../claim.ts";
import type { WorktreeOwner } from "../record.ts";
import { snapshotCheckout } from "../snapshot.ts";

export async function ownClaimant(sessionId: string) {
	return { pid: process.pid, pgid: await readOwnProcessGroup(), sessionId } satisfies Claimant;
}

export async function protectedRootsOf(cwd: string, root: string) {
	return [...(await listProtectedRoots(cwd)), ...(await pathForms(root))];
}

export interface SnapshotWorktreeInput {
	checkout: Checkout;
	root: string;
	relativeCwd: string;
	childSessionId: string;
	childId: string;
	agent: string;
	owner: WorktreeOwner;
}

export async function createFromLaunchSnapshot(input: SnapshotWorktreeInput) {
	const { checkout, root, relativeCwd, childSessionId, childId, agent, owner } = input;
	const snapshot = await snapshotCheckout(checkout, { message: "pi-subagents launch snapshot" });

	return createChildWorktree({
		checkout,
		snapshotCommit: snapshot.commit,
		root,
		childId,
		agent,
		record: { childSessionId, childId, agent, parentRoot: checkout.topLevel, relativeCwd, owner },
		protectedRoots: await protectedRootsOf(checkout.topLevel, root),
	});
}

export async function failureAfterCleanup(cause: Error, failedCleanup: string, cleanup: () => Promise<void>) {
	try {
		await cleanup();
	} catch (error) {
		const failure = error instanceof Error ? error.message : String(error);

		return new Error(`${cause.message}; ${failedCleanup} also failed: ${failure}`, { cause: error });
	}

	return cause;
}
