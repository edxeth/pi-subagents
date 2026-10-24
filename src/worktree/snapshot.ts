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
 *
 * Untracked nested repositories are not saved: one with a commit is recorded
 * as a gitlink (an empty folder in a checkout of the snapshot), one without a
 * commit is left out, since `git add -A` refuses it. Both are reported in
 * `unsavedFolders`.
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

interface SnapshotOptions {
	/**
	 * The message of the snapshot commit, made only when the snapshot differs
	 * from HEAD. It names the step that took the snapshot, so a launch snapshot
	 * and the captures after it differ in `git log` of a child branch.
	 */
	message: "pi-subagents launch snapshot" | "pi-subagents capture" | "pi-subagents capture check";
}

export interface CheckoutSnapshot {
	/** The snapshot commit; equals `head` when nothing differs from HEAD. */
	commit: string;
	/** The snapshot's tree id. */
	tree: string;
	/** The checkout's HEAD commit when the snapshot was taken. */
	head: string;
	/**
	 * Untracked nested repositories, relative to the top-level folder, sorted:
	 * their content is never saved. Submodules recorded in HEAD are not listed.
	 */
	unsavedFolders: string[];
}

/**
 * The checkout's HEAD commit. Fails with `no-commits` on an unborn HEAD (HEAD
 * names a branch that does not exist yet: a new repository or an orphan
 * branch), and with `repository-unreadable`
 * when HEAD names a commit Git cannot read.
 */
export async function resolveHead(checkout: Checkout): Promise<string> {
	const outcome = await runGit(checkout.topLevel, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);

	if (outcome.status === 0) return outcome.stdout.trim();

	if (await isUnbornHead(checkout.topLevel)) {
		throw new ChildWorktreeError(
			"no-commits",
			`the current branch of ${checkout.topLevel} has no commits yet; a child worktree needs a commit to start from`,
		);
	}

	throw new ChildWorktreeError(
		"repository-unreadable",
		`the HEAD of ${checkout.topLevel} does not resolve to a commit; check the repository with \`git status\``,
	);
}

/** HEAD names a branch, and `show-ref --verify` reports that branch missing (exit 1); a broken branch exits 128. */
async function isUnbornHead(topLevel: string): Promise<boolean> {
	const head = await runGit(topLevel, ["symbolic-ref", "--quiet", "HEAD"]);

	if (head.status !== 0) return false;
	const branch = await runGit(topLevel, ["show-ref", "--verify", "--quiet", head.stdout.trim()]);

	return branch.status === 1;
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

interface NestedRepository {
	/** Relative to the top-level folder, without a final `/`. */
	folder: string;
	hasCommit: boolean;
}

/**
 * The untracked nested repositories, as Git itself judges them: without
 * `--directory`, `ls-files -o` enters untracked folders and stops only at a
 * nested repository, which it lists with a final `/`. (`--directory` would
 * hide a nested repository inside an untracked folder, and a folder that only
 * holds an invalid `.git` entry is not a repository.) Ignored folders are not
 * entered; submodules recorded in the index are tracked, so not listed.
 */
async function listNestedRepositories(
	topLevel: string,
	env: Readonly<Record<string, string>>,
): Promise<NestedRepository[]> {
	const untracked = splitNul(await git(topLevel, ["ls-files", "-z", "-o", "--exclude-standard"], { env }));
	const folders = untracked.flatMap((path) => (path.endsWith("/") ? [path.slice(0, -1)] : []));

	return Promise.all(
		folders.map(async (folder) => {
			// Any failure counts as no commit: the folder is left out, and its content is not saved either way.
			const outcome = await runGit(join(topLevel, folder), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);

			return { folder, hasCommit: outcome.status === 0 };
		}),
	);
}

/**
 * `git add -A` with every nested repository without a commit excluded, as a
 * literal path (`*`, `?`, `[` in a folder name are not wildcards).
 */
function addAllArgs(nested: readonly NestedRepository[]): string[] {
	const excludes = nested.flatMap(({ folder, hasCommit }) => (hasCommit ? [] : [`:(exclude,literal)${folder}`]));

	return excludes.length === 0 ? ["add", "-A"] : ["add", "-A", "--", ".", ...excludes];
}

/**
 * Inherited settings that change what the exclusions match: a true
 * `GIT_LITERAL_PATHSPECS` turns the magic off (the add then fails), a true
 * `GIT_ICASE_PATHSPECS` also excludes a sibling whose name differs in case.
 */
const PATHSPEC_ENV = { GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" } as const;

interface SnapshotTree {
	tree: string;
	unsavedFolders: string[];
}

/**
 * Build the snapshot tree in a private index copy: clear the flags that hide
 * working files (so an edited flagged file is read and a missing one is
 * recorded as deleted), then `git add -A` and `write-tree` against that copy.
 */
async function writeSnapshotTree(topLevel: string): Promise<SnapshotTree> {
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

		const nested = await listNestedRepositories(topLevel, env);
		await git(topLevel, addAllArgs(nested), { env: { ...env, ...PATHSPEC_ENV } });
		const tree = (await git(topLevel, ["write-tree"], { env })).trim();

		return { tree, unsavedFolders: nested.map(({ folder }) => folder).toSorted() };
	} finally {
		await rm(privateDir, { recursive: true, force: true });
	}
}

/**
 * Snapshot a checkout: its HEAD when nothing differs, otherwise a commit of
 * the snapshot tree whose parent is HEAD, with `options.message`. Fails with
 * `no-commits` on an unborn HEAD and with `sparse-checkout` when sparse
 * checkout is enabled.
 * Moves no ref and leaves the checkout's index and files untouched.
 */
export async function snapshotCheckout(checkout: Checkout, options: SnapshotOptions): Promise<CheckoutSnapshot> {
	const head = await resolveHead(checkout);
	await rejectSparseCheckout(checkout);
	const { tree, unsavedFolders } = await writeSnapshotTree(checkout.topLevel);
	const headTree = (await git(checkout.topLevel, ["rev-parse", `${head}^{tree}`])).trim();

	if (tree === headTree) return { commit: head, tree, head, unsavedFolders };

	const commit = await git(
		checkout.topLevel,
		[...SNAPSHOT_COMMIT_CONFIG, "commit-tree", tree, "-p", head, "-m", options.message],
		{ env: SNAPSHOT_IDENTITY_ENV },
	);

	return { commit: commit.trim(), tree, head, unsavedFolders };
}
