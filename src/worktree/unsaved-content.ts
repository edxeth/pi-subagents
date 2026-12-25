import type { Dirent } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { git, splitNul } from "./git.ts";

const GITLINK_MODE = "160000";

async function findNestedGitEntries(topLevel: string) {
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

export async function listGitlinks(gitCwd: string, tree: string) {
	const records = splitNul(await git(gitCwd, ["ls-tree", "-r", "-z", "--full-tree", tree]));

	return records.flatMap((record) =>
		record.startsWith(`${GITLINK_MODE} `) ? [record.slice(record.indexOf("\t") + 1)] : [],
	);
}

async function findFilledGitlinkFolders(gitCwd: string, topLevel: string, tree: string) {
	const filled: string[] = [];

	for (const path of await listGitlinks(gitCwd, tree)) {
		// oxlint-disable-next-line no-await-in-loop -- gitlinks are few, and the reason lists them in tree order
		if (!(await isEmptyOrMissing(join(topLevel, path)))) filled.push(path);
	}

	return filled;
}

export type UnsavableContent = "nested-repositories" | "filled-gitlink-folders";

interface FoundContent {
	kind: UnsavableContent;
	paths: string[];
}

// WARNING: a commit never holds this content and Git's own comparisons do not show it, so no path may delete a folder that has any.
export async function findContentGitCannotSave(content: { gitCwd: string; folder: string; tree: string }) {
	const { gitCwd, folder, tree } = content;
	const nested = await findNestedGitEntries(folder);

	if (nested.length > 0) return { kind: "nested-repositories", paths: nested } satisfies FoundContent;

	const filled = await findFilledGitlinkFolders(gitCwd, folder, tree);

	return filled.length > 0 ? ({ kind: "filled-gitlink-folders", paths: filled } satisfies FoundContent) : undefined;
}
