import { join } from "node:path";
import { readOwnProcessGroup } from "../runtime/process-group-liveness.ts";
import { git, splitNul } from "../worktree/git.ts";
import { writeChildIdentity } from "../worktree/record.ts";

const GITLINK_MODE = "160000";

interface WorktreeChildSettings {
	worktreePath: string;
	parentRoot: string;
	recordsFolder: string;
	branch: string;
}

export interface WorktreeChild {
	promptNote(): Promise<string>;
	recordIdentity(): Promise<string | undefined>;
}

function errorText(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

function requiredEnv(env: NodeJS.ProcessEnv, name: string) {
	const value = env[name]?.trim();

	if (!value) {
		throw new Error(`${name} is blank while PI_SUBAGENT_WORKTREE_PATH is set; the launch sets every worktree value`);
	}

	return value;
}

function readSettings(env: NodeJS.ProcessEnv) {
	return {
		worktreePath: requiredEnv(env, "PI_SUBAGENT_WORKTREE_PATH"),
		parentRoot: requiredEnv(env, "PI_SUBAGENT_WORKTREE_PARENT_ROOT"),
		recordsFolder: requiredEnv(env, "PI_SUBAGENT_WORKTREE_RECORDS"),
		branch: requiredEnv(env, "PI_SUBAGENT_WORKTREE_BRANCH"),
	} satisfies WorktreeChildSettings;
}

async function listUnsavedFolders(worktreePath: string) {
	const folders: string[] = [];

	for (const record of splitNul(await git(worktreePath, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"]))) {
		const mode = record.slice(0, record.indexOf(" "));

		if (mode === GITLINK_MODE) folders.push(join(worktreePath, record.slice(record.indexOf("\t") + 1)));
	}

	return folders;
}

function unsavedFoldersLines(folders: readonly string[] | Error) {
	if (folders instanceof Error) {
		return [
			`- The folders whose content is never saved could not be listed (${folders.message}). Do not write into an empty folder that stands for another repository.`,
		];
	}

	if (folders.length === 0) return [];

	return [`- These folders are empty here, and nothing written in them is ever saved: ${folders.join(", ")}.`];
}

function formatPromptNote(settings: WorktreeChildSettings, folders: readonly string[] | Error) {
	const { worktreePath, parentRoot, branch } = settings;
	const example = join("path", "to", "file");

	return [
		"# Child worktree",
		"",
		`You work in your own Git worktree ${worktreePath}, a copy of the parent checkout ${parentRoot} made when you were launched. Your work is handed back from your branch; changes made anywhere else are not part of it.`,
		"",
		`- Edit this repository only in ${worktreePath}. Your task, earlier messages, and files can name paths in ${parentRoot}: use the same path in your worktree instead (${join(parentRoot, example)} becomes ${join(worktreePath, example)}).`,
		`- The branch ${branch} is checked out on purpose. Do not create, switch, or push branches. You may commit on this branch.`,
		...unsavedFoldersLines(folders),
	].join("\n");
}

export function createWorktreeChild(env: NodeJS.ProcessEnv) {
	const settings = readSettings(env);
	let note: Promise<string> | undefined;

	return {
		promptNote() {
			note ??= listUnsavedFolders(settings.worktreePath).then(
				(folders) => formatPromptNote(settings, folders),
				(error: Error) => formatPromptNote(settings, error),
			);

			return note;
		},

		async recordIdentity() {
			const file = join(settings.recordsFolder, "child.json");

			try {
				await writeChildIdentity(settings.recordsFolder, { pid: process.pid, pgid: await readOwnProcessGroup() });

				return undefined;
			} catch (error) {
				return `Could not record this child's process identity in ${file}: ${errorText(error)}`;
			}
		},
	} satisfies WorktreeChild;
}
