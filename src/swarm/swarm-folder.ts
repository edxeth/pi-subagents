import { join } from "node:path";
import { getSessionArtifactDir } from "../artifact-storage.ts";
import { runGit } from "../worktree/git.ts";
import { isWithin, listRepositoryCheckouts, realpathOfNearestExisting } from "../worktree/paths.ts";

const SWARM_FOLDER = "swarm";

export function swarmRootOf(cwd: string, sessionId: string) {
	return join(getSessionArtifactDir(cwd, sessionId), SWARM_FOLDER);
}

async function repositoryCheckouts(cwd: string) {
	const probe = await runGit(cwd, ["rev-parse", "--show-toplevel"], { env: { LC_ALL: "C" } });

	if (probe.status !== 0) return [];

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
