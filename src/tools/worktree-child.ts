import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { readOwnProcessGroup } from "../runtime/process-group-liveness.ts";
import { git, splitNul } from "../worktree/git.ts";
import { createWorktreeGuard, type GuardInput, type WorktreeGuard } from "../worktree/guard.ts";
import { listProtectedRoots, pathForms } from "../worktree/paths.ts";
import { writeChildIdentity } from "../worktree/record.ts";
import { PI_SUBAGENTS_TOOL_NAMES } from "./tool-names.ts";

export const PROTECTED_ROOTS_REFRESH_MS = 30_000;

const GITLINK_MODE = "160000";

interface WorktreeChildSettings {
	root: string;
	worktreePath: string;
	parentRoot: string;
	recordsFolder: string;
	branch: string;
}

interface ToolCallBlock {
	block: true;
	reason: string;
}

export interface WorktreeChild {
	promptNote(): Promise<string>;
	checkToolCall(toolName: string, input: ToolCallEvent["input"]): Promise<ToolCallBlock | undefined>;
	recordIdentity(): Promise<string | undefined>;
}

interface WorktreeChildOptions {
	now?: () => number;
	listCheckouts?: (worktreePath: string) => Promise<string[]>;
}

function jsonInput(input: ToolCallEvent["input"]) {
	const data: GuardInput = JSON.parse(JSON.stringify(input));

	return data;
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
		root: requiredEnv(env, "PI_SUBAGENT_WORKTREE_ROOT"),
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
		`- Work only in ${worktreePath}. Your task, earlier messages, and files can name paths in ${parentRoot}: use the same path in your worktree instead (${join(parentRoot, example)} becomes ${join(worktreePath, example)}).`,
		"- Tool calls that name another checkout of this repository, or another child's worktree, are blocked.",
		`- The branch ${branch} is checked out on purpose. Do not create, switch, or push branches. You may commit on this branch.`,
		...unsavedFoldersLines(folders),
	].join("\n");
}

type CheckoutLister = NonNullable<WorktreeChildOptions["listCheckouts"]>;

async function buildGuard(settings: WorktreeChildSettings, listCheckouts: CheckoutLister) {
	const { root, worktreePath } = settings;

	const [checkoutRoots, worktreeRootForms, ownWorktree, ownWorktreeForms] = await Promise.all([
		listCheckouts(worktreePath),
		pathForms(root),
		realpath(worktreePath),
		pathForms(worktreePath),
	]);

	return createWorktreeGuard({
		protectedRoots: [...checkoutRoots, ...worktreeRootForms],
		ownWorktree,
		ownWorktreeForms,
		exemptTools: PI_SUBAGENTS_TOOL_NAMES,
	});
}

function refreshingGuard(settings: WorktreeChildSettings, now: () => number, listCheckouts: CheckoutLister) {
	let listed: { guard: WorktreeGuard; at: number } | undefined;
	let listing: Promise<WorktreeGuard> | undefined;

	const list = async () => {
		const at = now();
		const guard = await buildGuard(settings, listCheckouts);
		listed = { guard, at };

		return guard;
	};

	return async () => {
		if (listed && now() - listed.at <= PROTECTED_ROOTS_REFRESH_MS) return listed.guard;

		listing ??= list().finally(() => {
			listing = undefined;
		});

		try {
			return await listing;
		} catch (error) {
			if (listed) return listed.guard;

			throw error;
		}
	};
}

export function createWorktreeChild(env: NodeJS.ProcessEnv, options: WorktreeChildOptions = {}) {
	const settings = readSettings(env);
	const listCheckouts = options.listCheckouts ?? ((worktreePath: string) => listProtectedRoots(worktreePath));
	const guard = refreshingGuard(settings, options.now ?? Date.now, listCheckouts);
	let note: Promise<string> | undefined;

	return {
		promptNote() {
			note ??= listUnsavedFolders(settings.worktreePath).then(
				(folders) => formatPromptNote(settings, folders),
				(error: Error) => formatPromptNote(settings, error),
			);

			return note;
		},

		async checkToolCall(toolName, input) {
			const found = (await guard()).check(toolName, jsonInput(input));

			return found ? { block: true, reason: found.message } : undefined;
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
