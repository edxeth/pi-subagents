import { mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { hasErrorCode } from "../error-code.ts";
import { getSessionCacheDir } from "../cache-paths.ts";
import { PI_SUBAGENT_CACHE_DIR } from "../launch-contract/child-launch-env.ts";
import { findRepositoryCheckoutHolding } from "../worktree/paths.ts";

async function rootRefusal(swarmRoot: string, cwd: string) {
	const cannotTell = (reason: string) =>
		`/swarm cannot tell whether ${swarmRoot} is inside a checkout of this repository, so it keeps no board there: ${reason}. Fix that, then run /swarm again.`;

	try {
		const holding = await findRepositoryCheckoutHolding(swarmRoot, cwd);

		if (holding.kind === "none") return undefined;

		if (holding.kind === "hidden-repository") {
			return cannotTell(
				`${holding.gitFolder} has a .git entry that Git does not see from ${cwd} (for example because of GIT_CEILING_DIRECTORIES), so the board's safety cannot be established`,
			);
		}

		return `/swarm cannot keep its board in ${swarmRoot}: that folder is inside ${holding.checkout}, a checkout of this repository, and a worktree child would use its own copy of that folder. Set ${PI_SUBAGENT_CACHE_DIR} to a folder outside every checkout of the repository, then run /swarm again.`;
	} catch (error) {
		return cannotTell(error instanceof Error ? error.message : String(error));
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
			if (!hasErrorCode(error, "EEXIST")) throw error;
		}
	}
}

export async function claimSwarmFolder(cwd: string, sessionId: string) {
	const swarmRoot = join(getSessionCacheDir(cwd, sessionId), "swarm");
	const refusal = await rootRefusal(swarmRoot, cwd);

	if (refusal !== undefined) return { claimed: false, refusal } as const;

	return { claimed: true, folder: createNextFolder(swarmRoot) } as const;
}
