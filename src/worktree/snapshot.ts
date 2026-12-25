import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { getCacheRoot } from "../cache-paths.ts";
import { ChildWorktreeError } from "./errors.ts";
import { git, runGit, splitNul, stripFinalNewline } from "./git.ts";
import { type Checkout, isWithin, realpathOfNearestExisting } from "./paths.ts";

const SNAPSHOT_COMMIT_CONFIG = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false"] as const;

const SNAPSHOT_IDENTITY_ENV = {
	GIT_AUTHOR_NAME: "pi-subagents",
	GIT_AUTHOR_EMAIL: "pi-subagents@localhost",
	GIT_COMMITTER_NAME: "pi-subagents",
	GIT_COMMITTER_EMAIL: "pi-subagents@localhost",
} as const;

interface SnapshotOptions {
	message: "pi-subagents launch snapshot" | "pi-subagents capture" | "pi-subagents capture check";
}

interface CheckoutSnapshot {
	commit: string;
	tree: string;
	head: string;
}

export async function resolveHead(checkout: Checkout) {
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

async function isUnbornHead(topLevel: string) {
	const head = await runGit(topLevel, ["symbolic-ref", "--quiet", "HEAD"]);

	if (head.status !== 0) return false;
	const branch = await runGit(topLevel, ["show-ref", "--verify", "--quiet", head.stdout.trim()]);

	return branch.status === 1;
}

export async function isSparseCheckout(checkout: Checkout) {
	const outcome = await runGit(checkout.topLevel, ["config", "--type=bool", "--get", "core.sparseCheckout"]);

	return outcome.status === 0 && outcome.stdout.trim() === "true";
}

async function rejectSparseCheckout(checkout: Checkout) {
	if (await isSparseCheckout(checkout)) {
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

async function listFlaggedEntries(topLevel: string) {
	const flagged: FlaggedEntries = { assumeUnchanged: [], skipWorktree: [] };

	for (const record of splitNul(await git(topLevel, ["ls-files", "-z", "-v"]))) {
		const tag = record[0];
		const path = record.slice(2);

		if (tag !== tag.toUpperCase()) flagged.assumeUnchanged.push(path);

		if (tag === "S" || tag === "s") flagged.skipWorktree.push(path);
	}

	return flagged;
}

async function listRepositoriesWithoutCommits(topLevel: string, env: Readonly<Record<string, string>>) {
	const untracked = splitNul(await git(topLevel, ["ls-files", "-z", "-o", "--exclude-standard"], { env }));
	const nested = untracked.flatMap((path) => (path.endsWith("/") ? [path.slice(0, -1)] : []));

	const withoutCommits = await Promise.all(
		nested.map(async (folder) => {
			const outcome = await runGit(join(topLevel, folder), ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);

			return outcome.status === 0 ? [] : [folder];
		}),
	);

	return withoutCommits.flat();
}

const CACHE_CONTENT_FOLDERS = ["projects", "llm-verifier"] as const;

// WARNING: the cache holds copies of prompts and verified-run environments, which a snapshot must never commit.
async function cacheFoldersInside(topLevel: string) {
	const cache = await realpathOfNearestExisting(getCacheRoot());
	const top = await realpathOfNearestExisting(topLevel);

	return CACHE_CONTENT_FOLDERS.flatMap((name) => {
		const folder = join(cache, name);

		return isWithin(folder, top) ? [relative(top, folder)] : [];
	});
}

function addAllArgs(excludedFolders: readonly string[]) {
	const excludes = excludedFolders.map((folder) => `:(exclude,literal)${folder}`);

	return excludes.length === 0 ? ["add", "-A"] : ["add", "-A", "--", ".", ...excludes];
}

const PATHSPEC_ENV = { GIT_LITERAL_PATHSPECS: "0", GIT_ICASE_PATHSPECS: "0" } as const;

async function writeSnapshotTree(topLevel: string) {
	const indexPath = resolve(topLevel, stripFinalNewline(await git(topLevel, ["rev-parse", "--git-path", "index"])));
	const privateDir = await mkdtemp(join(tmpdir(), "pi-subagents-index-"));

	try {
		const privateIndex = join(privateDir, "index");

		if (existsSync(indexPath)) await copyFile(indexPath, privateIndex);
		const env = { GIT_INDEX_FILE: privateIndex };
		const flagged = await listFlaggedEntries(topLevel);

		// WARNING: git update-index applies only one flag option per call.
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

		const withoutCommits = await listRepositoriesWithoutCommits(topLevel, env);
		const cacheFolders = await cacheFoldersInside(topLevel);

		if (cacheFolders.length > 0) {
			const pathspecs = cacheFolders.map((folder) => `:(literal)${folder}`);
			await git(topLevel, ["rm", "-r", "--cached", "--quiet", "--ignore-unmatch", "--", ...pathspecs], {
				env: { ...env, ...PATHSPEC_ENV },
			});
		}

		await git(topLevel, addAllArgs([...withoutCommits, ...cacheFolders]), { env: { ...env, ...PATHSPEC_ENV } });

		return (await git(topLevel, ["write-tree"], { env })).trim();
	} finally {
		await rm(privateDir, { recursive: true, force: true });
	}
}

export async function snapshotCheckout(checkout: Checkout, options: SnapshotOptions) {
	const head = await resolveHead(checkout);
	await rejectSparseCheckout(checkout);
	const tree = await writeSnapshotTree(checkout.topLevel);
	const headTree = (await git(checkout.topLevel, ["rev-parse", `${head}^{tree}`])).trim();

	if (tree === headTree) return { commit: head, tree, head } satisfies CheckoutSnapshot;

	const commit = await git(
		checkout.topLevel,
		[...SNAPSHOT_COMMIT_CONFIG, "commit-tree", tree, "-p", head, "-m", options.message],
		{ env: SNAPSHOT_IDENTITY_ENV },
	);

	return { commit: commit.trim(), tree, head } satisfies CheckoutSnapshot;
}
