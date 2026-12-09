import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { getArtifactProjectName } from "../artifact-storage.ts";
import { ChildWorktreeError } from "../worktree/errors.ts";
import {
	describeCheckout,
	findUnrecognizedGitFolder,
	isWithin,
	listRepositoryCheckouts,
	realpathOfNearestExisting,
} from "../worktree/paths.ts";

export function swarmRootOf(cwd: string, sessionId: string) {
	return join(getAgentDir(), "cache", "pi-subagents", getArtifactProjectName(cwd), "swarm", sessionId);
}

async function repositoryCheckouts(cwd: string) {
	try {
		await describeCheckout(cwd);
	} catch (error) {
		if (!(error instanceof ChildWorktreeError) || error.code !== "not-a-repository") throw error;

		// WARNING: a child may run where Git does see the enclosing checkout (its cwd at the top level), so a ceiling that hides it from the lead proves nothing.
		const { GIT_CEILING_DIRECTORIES: _ceiling, ...withoutCeiling } = process.env;
		const hidden = await findUnrecognizedGitFolder(cwd, withoutCeiling);

		if (hidden !== undefined) {
			throw new Error(
				`${hidden} has a .git entry that Git does not see from ${cwd} (for example because of GIT_CEILING_DIRECTORIES), so the board's safety cannot be established`,
				{ cause: error },
			);
		}

		return [];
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
