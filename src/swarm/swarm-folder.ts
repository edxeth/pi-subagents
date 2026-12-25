import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { getSessionCacheDir } from "../cache-paths.ts";
import { PI_SUBAGENT_CACHE_DIR } from "../launch-contract/child-launch-env.ts";
import { ChildWorktreeError } from "../worktree/errors.ts";
import {
	describeCheckout,
	findUnrecognizedGitFolder,
	isWithin,
	listRepositoryCheckouts,
	realpathOfNearestExisting,
} from "../worktree/paths.ts";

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

async function checkoutHolding(swarmRoot: string, cwd: string) {
	const realRoot = await realpathOfNearestExisting(swarmRoot);

	for (const checkout of await repositoryCheckouts(cwd)) {
		// oxlint-disable-next-line no-await-in-loop -- one realpath at a time names the first checkout found
		if (isWithin(realRoot, await realpathOfNearestExisting(checkout))) return checkout;
	}

	return undefined;
}

async function rootRefusal(swarmRoot: string, cwd: string) {
	try {
		const checkout = await checkoutHolding(swarmRoot, cwd);

		if (checkout === undefined) return undefined;

		return `/swarm cannot keep its board in ${swarmRoot}: that folder is inside ${checkout}, a checkout of this repository, and a worktree child would use its own copy of that folder. Set ${PI_SUBAGENT_CACHE_DIR} to a folder outside every checkout of the repository, then run /swarm again.`;
	} catch (error) {
		return `/swarm cannot tell whether ${swarmRoot} is inside a checkout of this repository, so it keeps no board there: ${error instanceof Error ? error.message : String(error)}. Fix that, then run /swarm again.`;
	}
}

function highestSwarmNumber(swarmRoot: string) {
	let highest = 0;

	for (const name of readdirSync(swarmRoot)) {
		if (/^[1-9]\d*$/.test(name)) highest = Math.max(highest, Number(name));
	}

	return highest;
}

function createNextFolder(swarmRoot: string) {
	mkdirSync(swarmRoot, { recursive: true });

	for (;;) {
		const folder = join(swarmRoot, String(highestSwarmNumber(swarmRoot) + 1));

		try {
			mkdirSync(folder);

			return folder;
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
	}
}

export async function claimSwarmFolder(cwd: string, sessionId: string) {
	const swarmRoot = join(getSessionCacheDir(cwd, sessionId), "swarm");
	const refusal = await rootRefusal(swarmRoot, cwd);

	if (refusal !== undefined) return { claimed: false, refusal } as const;

	return { claimed: true, folder: createNextFolder(swarmRoot) } as const;
}
