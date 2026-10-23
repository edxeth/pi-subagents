import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { git, runGit, splitNul, stripFinalNewline } from "./git.ts";
import type { Checkout } from "./paths.ts";

/**
 * The snapshot routine of a checkout: HEAD plus every tracked, staged,
 * unstaged, and untracked non-ignored file, read through a private copy of
 * the index, so the checkout's own index and files are never touched. A
 * launch takes it of the parent checkout; a capture takes it of the child
 * worktree. No Pi imports: the detached verifier supervisor loads this module.
 */

/** The commit is bookkeeping: no hooks and no signing, so repository settings cannot block or alter it. */
const SNAPSHOT_COMMIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"] as const;

/**
 * The fixed identity, given through the environment: the ident variables win
 * over every configuration, so an inherited `GIT_AUTHOR_NAME` (even an empty
 * one, which Git rejects) cannot replace it.
 */
const SNAPSHOT_IDENTITY_ENV = {
	GIT_AUTHOR_NAME: "pi-subagents",
	GIT_AUTHOR_EMAIL: "pi-subagents@localhost",
	GIT_COMMITTER_NAME: "pi-subagents",
	GIT_COMMITTER_EMAIL: "pi-subagents@localhost",
} as const;

export interface CheckoutSnapshot {
	/** The snapshot commit; equals `head` when nothing differs from HEAD. */
	commit: string;
	/** The snapshot's tree id. */
	tree: string;
	/** The checkout's HEAD commit when the snapshot was taken. */
	head: string;
}

/** The checkout's HEAD commit. Fails with `no-commits` on an unborn HEAD. */
export async function resolveHead(checkout: Checkout): Promise<string> {
	const outcome = await runGit(checkout.topLevel, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);

	if (outcome.status !== 0) {
		throw new ChildWorktreeError(
			"no-commits",
			`${checkout.topLevel} is a Git repository without commits; a child worktree needs a commit to start from`,
		);
	}

	return outcome.stdout.trim();
}

/**
 * Sparse checkout is refused: clearing the skip-worktree flags in the private
 * index would stage the files sparse checkout left out as deleted.
 */
async function rejectSparseCheckout(checkout: Checkout): Promise<void> {
	const outcome = await runGit(checkout.topLevel, ["config", "--type=bool", "--get", "core.sparseCheckout"]);

	if (outcome.status === 0 && outcome.stdout.trim() === "true") {
		throw new ChildWorktreeError(
			"sparse-checkout",
			`${checkout.topLevel} has sparse checkout enabled; sparse checkout is not supported for child worktrees (run \`git sparse-checkout disable\` first)`,
		);
	}
}

interface FlaggedEntries {
	assumeUnchanged: string[];
	skipWorktree: string[];
}

/**
 * Index entries whose working file Git does not look at: `ls-files -v` tags
 * assume-unchanged entries with a lowercase letter and skip-worktree entries
 * with `S` (`s` when both flags are set).
 */
async function listFlaggedEntries(topLevel: string): Promise<FlaggedEntries> {
	const flagged: FlaggedEntries = { assumeUnchanged: [], skipWorktree: [] };

	for (const record of splitNul(await git(topLevel, ["ls-files", "-z", "-v"]))) {
		const tag = record[0];
		const path = record.slice(2);

		if (tag !== tag.toUpperCase()) flagged.assumeUnchanged.push(path);

		if (tag === "S" || tag === "s") flagged.skipWorktree.push(path);
	}

	return flagged;
}

/**
 * Build the snapshot tree in a private index copy: clear the flags that hide
 * working files (so an edited flagged file is read and a missing one is
 * recorded as deleted), then `git add -A` and `write-tree` against that copy.
 */
async function writeSnapshotTree(topLevel: string): Promise<string> {
	// `.git/index` does not exist in a linked worktree; Git names the right file.
	const indexPath = resolve(topLevel, stripFinalNewline(await git(topLevel, ["rev-parse", "--git-path", "index"])));
	const privateDir = await mkdtemp(join(tmpdir(), "pi-subagents-index-"));

	try {
		const privateIndex = join(privateDir, "index");

		if (existsSync(indexPath)) await copyFile(indexPath, privateIndex);
		const env = { GIT_INDEX_FILE: privateIndex };
		const flagged = await listFlaggedEntries(topLevel);

		// `update-index` applies one flag option per call.
		if (flagged.assumeUnchanged.length > 0) {
			await git(topLevel, ["update-index", "-z", "--no-assume-unchanged", "--stdin"], {
				env,
				input: `${flagged.assumeUnchanged.join("\0")}\0`,
			});
		}

		if (flagged.skipWorktree.length > 0) {
			await git(topLevel, ["update-index", "-z", "--no-skip-worktree", "--stdin"], {
				env,
				input: `${flagged.skipWorktree.join("\0")}\0`,
			});
		}

		await git(topLevel, ["add", "-A"], { env });

		return (await git(topLevel, ["write-tree"], { env })).trim();
	} finally {
		await rm(privateDir, { recursive: true, force: true });
	}
}

/**
 * Snapshot a checkout: its HEAD when nothing differs, otherwise a commit of
 * the snapshot tree whose parent is HEAD. Fails with `no-commits` on an
 * unborn HEAD and with `sparse-checkout` when sparse checkout is enabled.
 * Moves no ref and leaves the checkout's index and files untouched.
 */
export async function snapshotCheckout(checkout: Checkout): Promise<CheckoutSnapshot> {
	const head = await resolveHead(checkout);
	await rejectSparseCheckout(checkout);
	const tree = await writeSnapshotTree(checkout.topLevel);
	const headTree = (await git(checkout.topLevel, ["rev-parse", `${head}^{tree}`])).trim();

	if (tree === headTree) return { commit: head, tree, head };

	const commit = await git(
		checkout.topLevel,
		[...SNAPSHOT_COMMIT_CONFIG, "commit-tree", tree, "-p", head, "-m", "pi-subagents snapshot"],
		{ env: SNAPSHOT_IDENTITY_ENV },
	);

	return { commit: commit.trim(), tree, head };
}
