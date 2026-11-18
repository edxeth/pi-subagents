import type { Dirent } from "node:fs";
import { lstat, mkdtemp, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { git, readBranchTip, splitNul } from "./git.ts";
import { listRepositoryCheckouts, realpathOfNearestExisting } from "./paths.ts";
import { pathExists } from "./record-files.ts";

type UnregisteredRemoval = { kind: "removed" } | { kind: "kept"; reason: string };

const NAMED_PATHS_LIMIT = 10;

const GITLINK_MODE = "160000";

const GITFILE_PREFIX = "gitdir: ";

export async function findNestedGitEntries(topLevel: string) {
	const found: string[] = [];
	const folders = [""];

	for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
		// oxlint-disable-next-line no-await-in-loop -- one folder at a time keeps the walk's open handles bounded on huge trees
		const entries: Dirent[] = await readdir(join(topLevel, folder), { withFileTypes: true });

		for (const entry of entries) {
			const path = folder === "" ? entry.name : join(folder, entry.name);

			if (entry.name === ".git" && folder !== "") found.push(path);
			else if (entry.isDirectory()) folders.push(path);
		}
	}

	return found.toSorted();
}

async function isEmptyOrMissing(path: string) {
	try {
		const stats = await lstat(path);

		return stats.isDirectory() && (await readdir(path)).length === 0;
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) return true;

		throw error;
	}
}

export async function findFilledGitlinkFolders(gitCwd: string, topLevel: string, tree: string) {
	const filled: string[] = [];

	for (const record of splitNul(await git(gitCwd, ["ls-tree", "-r", "-z", tree]))) {
		const tab = record.indexOf("\t");
		const mode = record.slice(0, record.indexOf(" "));
		const path = record.slice(tab + 1);

		// oxlint-disable-next-line no-await-in-loop -- gitlinks are few, and the reason lists them in tree order
		if (mode === GITLINK_MODE && !(await isEmptyOrMissing(join(topLevel, path)))) filled.push(path);
	}

	return filled;
}

export async function removeFolderIfEmpty(folder: string) {
	try {
		await rmdir(folder);
	} catch {}
}

export async function removeEmptyRepositoryFolder(worktreePath: string) {
	await removeFolderIfEmpty(dirname(worktreePath));
}

export function parseGitFile(content: string) {
	if (!content.startsWith(GITFILE_PREFIX)) return undefined;

	const path = content.slice(GITFILE_PREFIX.length);
	const withoutNewline = path.endsWith("\n") ? path.slice(0, -1) : path;

	return withoutNewline === "" ? undefined : withoutNewline;
}

export function pathsNotInCommit(records: readonly string[]) {
	const paths: string[] = [];

	for (let i = 0; i + 1 < records.length; i += 2) {
		const path = records[i + 1];

		if (records[i] !== "D" && path !== undefined) paths.push(path);
	}

	return paths;
}

export async function findLostRegistration(commonDir: string, worktreePath: string) {
	const gitPath = join(worktreePath, ".git");

	if (!(await pathExists(gitPath)) || !(await lstat(gitPath)).isFile()) return undefined;

	const named = parseGitFile(await readFile(gitPath, "utf8"));

	if (named === undefined) return undefined;

	const adminDir = resolve(worktreePath, named);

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

export function describeLostRegistration(worktreePath: string, adminDir: string) {
	return `Git lost track of the worktree ${worktreePath} (its registration ${adminDir} is gone, usually because a process kept writing into the folder while Git removed it)`;
}

function namePaths(paths: readonly string[]) {
	const named = paths.slice(0, NAMED_PATHS_LIMIT).join(", ");

	return paths.length > NAMED_PATHS_LIMIT ? `${named}, and ${paths.length - NAMED_PATHS_LIMIT} more` : named;
}

async function findContentOutsideCommit(commonDir: string, folder: string, commit: string) {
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

async function findUnsavedContent(commonDir: string, worktreePath: string, branch: string) {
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

export async function removeUnregisteredWorktree(input: {
	commonDir: string;
	worktreePath: string;
	branch: string;
	adminDir: string;
}) {
	const { commonDir, worktreePath, branch } = input;
	const lost = describeLostRegistration(worktreePath, input.adminDir);
	const unsaved = await findUnsavedContent(commonDir, worktreePath, branch);

	if (unsaved !== undefined) {
		return {
			kind: "kept",
			reason: `${lost}, and ${unsaved}; check the folder, save what you need, then delete it`,
		} satisfies UnregisteredRemoval;
	}

	try {
		await rm(worktreePath, { recursive: true, maxRetries: 5, retryDelay: 200 });
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);

		return {
			kind: "kept",
			reason: `${lost}; the child branch ${branch} holds all of its content, but deleting it failed (${detail}): a process probably still writes into it (\`lsof +D ${worktreePath}\` names it); stop that process, then start Pi again or delete the folder`,
		} satisfies UnregisteredRemoval;
	}

	await removeEmptyRepositoryFolder(worktreePath);

	return { kind: "removed" } satisfies UnregisteredRemoval;
}
