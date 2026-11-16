import type { Dirent } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { git, readBranchTip, splitNul } from "./git.ts";
import { listRepositoryCheckouts, realpathOfNearestExisting } from "./paths.ts";
import { pathExists } from "./record-files.ts";

/**
 * Child worktree folders that Git lost track of, the content checks that a
 * removal runs before it deletes a worktree, and the empty repository
 * folders that child worktrees leave behind.
 *
 * `git worktree remove` deletes the folder first and Git's registration (the
 * admin folder `<common dir>/worktrees/<name>`) second. When a process that
 * the child left running (a database server, a watcher) writes into the
 * folder meanwhile, the folder deletion fails with "Directory not empty",
 * but Git still deletes the registration. The folder then stays, and Git can
 * neither read it nor remove it. The leftover sweep deletes such a folder
 * when the child branch holds all of its content except ignored files: the
 * same rule as a removal through Git, which also deletes ignored files.
 *
 * No Pi imports: the detached verifier supervisor loads `src/worktree/`.
 */

export type UnregisteredRemoval = { kind: "removed" } | { kind: "kept"; reason: string };

/** At most this many paths are named in a reason; the rest are counted. */
const NAMED_PATHS_LIMIT = 10;

/** `ls-tree` mode of a gitlink: a commit of another repository, such as a submodule. */
const GITLINK_MODE = "160000";

const GITFILE_PREFIX = "gitdir: ";

/** Every `.git` entry below the top level, as paths relative to it; links are not followed. */
export async function findNestedGitEntries(topLevel: string): Promise<string[]> {
	const found: string[] = [];
	const folders = [""];

	for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
		// One folder at a time keeps the walk's open handles bounded on huge trees.
		// oxlint-disable-next-line no-await-in-loop
		const entries: Dirent[] = await readdir(join(topLevel, folder), { withFileTypes: true });

		for (const entry of entries) {
			const path = folder === "" ? entry.name : join(folder, entry.name);

			// The top level's own `.git` file links the worktree to its repository.
			if (entry.name === ".git" && folder !== "") found.push(path);
			else if (entry.isDirectory()) folders.push(path);
		}
	}

	return found.toSorted();
}

/** Whether nothing exists at `path` except, at most, an empty folder. */
async function isEmptyOrMissing(path: string): Promise<boolean> {
	try {
		const stats = await lstat(path);

		return stats.isDirectory() && (await readdir(path)).length === 0;
	} catch (error) {
		// A missing component, or one below a file, means nothing is there.
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return true;

		throw error;
	}
}

/**
 * Gitlink paths of `tree` whose folder below `topLevel` holds anything. Git
 * never reads into a gitlink folder, so a status or an index comparison
 * cannot see such content. `gitCwd` is a folder Git runs in for the tree.
 */
export async function findFilledGitlinkFolders(gitCwd: string, topLevel: string, tree: string): Promise<string[]> {
	const filled: string[] = [];

	for (const record of splitNul(await git(gitCwd, ["ls-tree", "-r", "-z", tree]))) {
		const tab = record.indexOf("\t");
		const mode = record.slice(0, record.indexOf(" "));
		const path = record.slice(tab + 1);

		// Sequential on purpose: gitlinks are few, and the reason lists them in tree order.
		// oxlint-disable-next-line no-await-in-loop
		if (mode === GITLINK_MODE && !(await isEmptyOrMissing(join(topLevel, path)))) filled.push(path);
	}

	return filled;
}

/**
 * Remove `folder` when it is empty. A failure leaves at most an empty folder,
 * which holds no work, so no failure is reported.
 */
export async function removeFolderIfEmpty(folder: string): Promise<void> {
	try {
		await rmdir(folder);
	} catch {
		// Not empty (another child's worktree), already gone, or not removable: an empty folder stays at worst.
	}
}

/** Remove the repository folder `<root>/<repository key>` above a removed child worktree when nothing else is in it. */
export async function removeEmptyRepositoryFolder(worktreePath: string): Promise<void> {
	await removeFolderIfEmpty(dirname(worktreePath));
}

/**
 * The path a `.git` file names, or undefined when `content` is not a gitfile:
 * `gitdir: <path>` with one optional final newline. The path may hold any
 * character, a newline included, as Git writes it.
 */
export function parseGitFile(content: string): string | undefined {
	if (!content.startsWith(GITFILE_PREFIX)) return undefined;

	const path = content.slice(GITFILE_PREFIX.length);
	const withoutNewline = path.endsWith("\n") ? path.slice(0, -1) : path;

	return withoutNewline === "" ? undefined : withoutNewline;
}

/**
 * Paths that `git diff --name-status -z` records show as added, changed, or of
 * another type, in output order. Deletions are left out: the commit still
 * holds a file that the folder lacks.
 */
export function pathsNotInCommit(records: readonly string[]): string[] {
	const paths: string[] = [];

	// Each change is a status record and a path record; `--no-renames` keeps it to one path.
	for (let i = 0; i + 1 < records.length; i += 2) {
		const path = records[i + 1];

		if (records[i] !== "D" && path !== undefined) paths.push(path);
	}

	return paths;
}

/**
 * The admin folder of `worktreePath` that is gone, when the folder's `.git`
 * file names the admin folder `<commonDir>/worktrees/<folder name>`, that
 * admin folder no longer exists, and no registration of the repository names the folder. Undefined
 * otherwise: the folder or its `.git` file is missing (then nothing proves
 * that the folder is still the child's worktree), the `.git` entry is a
 * folder or names another repository or an existing admin folder, or Git
 * still registers the folder.
 */
export async function findLostRegistration(commonDir: string, worktreePath: string): Promise<string | undefined> {
	const gitPath = join(worktreePath, ".git");

	if (!(await pathExists(gitPath)) || !(await lstat(gitPath)).isFile()) return undefined;

	const named = parseGitFile(await readFile(gitPath, "utf8"));

	if (named === undefined) return undefined;

	// Git writes a relative path with `worktree.useRelativePaths`; it is relative to the worktree.
	const adminDir = resolve(worktreePath, named);

	// Git names the admin folder after the worktree folder; a child id is unique, so no number is added. Another
	// name means a `.git` file of some other worktree of the repository, such as one copied into this folder.
	if (basename(dirname(adminDir)) !== "worktrees" || basename(adminDir) !== basename(worktreePath)) return undefined;

	const adminParent = await realpathOfNearestExisting(dirname(dirname(adminDir)));

	if (adminParent !== (await realpathOfNearestExisting(commonDir))) return undefined;

	if (await pathExists(adminDir)) return undefined;

	const realFolder = await realpathOfNearestExisting(worktreePath);

	const registered = await Promise.all(
		(await listRepositoryCheckouts(commonDir)).map((path) => realpathOfNearestExisting(path)),
	);

	return registered.includes(realFolder) ? undefined : adminDir;
}

/** The first message line for a folder Git lost track of. */
export function describeLostRegistration(worktreePath: string, adminDir: string): string {
	return `Git lost track of the worktree ${worktreePath} (its registration ${adminDir} is gone, usually because a process kept writing into the folder while Git removed it)`;
}

function namePaths(paths: readonly string[]): string {
	const named = paths.slice(0, NAMED_PATHS_LIMIT).join(", ");

	return paths.length > NAMED_PATHS_LIMIT ? `${named}, and ${paths.length - NAMED_PATHS_LIMIT} more` : named;
}

/**
 * Paths whose content in `folder` differs from `commit` or is missing from it,
 * ignored files excluded. Git reads the folder through a private index, with
 * the repository's ignore rules, as it reads a registered worktree.
 * `core.ignorecase` is off, so a name that differs from a tracked one only
 * in case is seen as its own file even where the repository says otherwise.
 */
async function findContentOutsideCommit(commonDir: string, folder: string, commit: string): Promise<string[]> {
	const indexDir = await mkdtemp(join(tmpdir(), "pi-subagents-unregistered-"));

	try {
		const env = { GIT_DIR: commonDir, GIT_WORK_TREE: folder, GIT_INDEX_FILE: join(indexDir, "index") };
		const exact = ["-c", "core.ignorecase=false"];

		await git(folder, [...exact, "read-tree", commit], { env });
		await git(folder, [...exact, "add", "--all", "--", "."], { env });

		const diff = await git(folder, [...exact, "diff", "--cached", "--no-renames", "--name-status", "-z", commit], {
			env,
		});

		return pathsNotInCommit(splitNul(diff));
	} finally {
		await rm(indexDir, { recursive: true, force: true });
	}
}

/**
 * Why the folder holds content that the tip of `branch` lacks, or undefined
 * when deleting it loses nothing but ignored files.
 */
async function findUnsavedContent(
	commonDir: string,
	worktreePath: string,
	branch: string,
): Promise<string | undefined> {
	const tip = await readBranchTip(commonDir, branch);

	if (tip === null) return `the child branch ${branch} does not exist to compare it with`;

	const changed = await findContentOutsideCommit(commonDir, worktreePath, tip);

	if (changed.length > 0) return `it holds content that the child branch ${branch} lacks: ${namePaths(changed)}`;

	const nested = await findNestedGitEntries(worktreePath);

	if (nested.length > 0) return `it holds repositories that the child branch cannot save: ${namePaths(nested)}`;

	const filled = await findFilledGitlinkFolders(commonDir, worktreePath, tip);

	if (filled.length > 0) return `it has content in gitlink folders, which Git does not see: ${namePaths(filled)}`;

	return undefined;
}

/**
 * Delete a child worktree folder that Git lost track of (see
 * `findLostRegistration`) when the tip of `branch` holds every non-ignored
 * file in it, and no repository and no filled gitlink folder is in it. The
 * caller holds the child's claim and has proven the child stopped.
 * Otherwise the folder stays and the outcome says why and what to do. A
 * process that writes into the folder between the check and the delete
 * loses that write, as it does with `git worktree remove`, which checks the
 * same way before it deletes.
 */
export async function removeUnregisteredWorktree(input: {
	commonDir: string;
	worktreePath: string;
	branch: string;
	adminDir: string;
}): Promise<UnregisteredRemoval> {
	const { commonDir, worktreePath, branch } = input;
	const lost = describeLostRegistration(worktreePath, input.adminDir);
	const unsaved = await findUnsavedContent(commonDir, worktreePath, branch);

	if (unsaved !== undefined) {
		return { kind: "kept", reason: `${lost}, and ${unsaved}; check the folder, save what you need, then delete it` };
	}

	try {
		// Retries cover a process that still creates files while the folder is deleted.
		await rm(worktreePath, { recursive: true, maxRetries: 5, retryDelay: 200 });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);

		return {
			kind: "kept",
			reason: `${lost}; the child branch ${branch} holds all of its content, but deleting it failed (${detail}): a process probably still writes into it (\`lsof +D ${worktreePath}\` names it); stop that process, then start Pi again or delete the folder`,
		};
	}

	await removeEmptyRepositoryFolder(worktreePath);

	return { kind: "removed" };
}
