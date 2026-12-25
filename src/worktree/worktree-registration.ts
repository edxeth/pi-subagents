import { rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { git, type GitError, gitFailure, runGit } from "./git.ts";

const LOCK_REASON = "pi-subagents";

export async function addLockedWorktree(cwd: string, target: readonly string[]) {
	await git(cwd, ["worktree", "add", "--quiet", "--lock", "--reason", LOCK_REASON, ...target]);
}

export async function removeFolderIfEmpty(folder: string) {
	try {
		await rmdir(folder);
	} catch {
		// WARNING: a leftover empty folder costs nothing, and an error here would report a finished removal as a kept worktree.
	}
}

export async function removeEmptyRepositoryFolder(worktreePath: string) {
	await removeFolderIfEmpty(dirname(worktreePath));
}

interface RemovalRefusal {
	error: GitError;
	relockFailure: string | undefined;
}

export async function removeRegisteredWorktree(cwd: string, worktreePath: string) {
	const wasLocked = (await runGit(cwd, ["worktree", "unlock", worktreePath])).status === 0;
	const args = ["worktree", "remove", worktreePath];
	const removal = await runGit(cwd, args);

	if (removal.status === 0) {
		await removeEmptyRepositoryFolder(worktreePath);

		return undefined;
	}

	const refusal: RemovalRefusal = { error: gitFailure(cwd, args, removal), relockFailure: undefined };

	if (wasLocked) {
		const relock = await runGit(cwd, ["worktree", "lock", "--reason", LOCK_REASON, worktreePath]);

		if (relock.status !== 0) refusal.relockFailure = relock.stderr.trim();
	}

	return refusal;
}
