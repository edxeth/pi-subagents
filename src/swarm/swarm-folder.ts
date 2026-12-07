import { join } from "node:path";
import { getSessionArtifactDir } from "../artifact-storage.ts";
import { ChildWorktreeError } from "../worktree/errors.ts";
import { describeCheckout, isWithin, listRepositoryCheckouts, realpathOfNearestExisting } from "../worktree/paths.ts";

const SWARM_FOLDER = "swarm";

export function swarmRootOf(cwd: string, sessionId: string) {
	return join(getSessionArtifactDir(cwd, sessionId), SWARM_FOLDER);
}

async function repositoryCheckouts(cwd: string) {
	try {
		await describeCheckout(cwd);
	} catch (error) {
		if (error instanceof ChildWorktreeError && error.code === "not-a-repository") return [];

		throw error;
	}

	return listRepositoryCheckouts(cwd);
}

export async function checkoutHoldingSwarmRoot(swarmRoot: string, cwd: string) {
	const realRoot = await realpathOfNearestExisting(swarmRoot);

	for (const checkout of await repositoryCheckouts(cwd)) {
		// oxlint-disable-next-line no-await-in-loop -- one realpath at a time names the first checkout found
		if (isWithin(realRoot, await realpathOfNearestExisting(checkout))) return checkout;
	}

	return undefined;
}
