import { realpath } from "node:fs/promises";
import { join } from "node:path";
import type { ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { readOwnProcessGroup } from "../runtime/process-group-liveness.ts";
import { git, splitNul } from "../worktree/git.ts";
import { createWorktreeGuard, type GuardInput, type WorktreeGuard } from "../worktree/guard.ts";
import { listProtectedRoots, pathForms } from "../worktree/paths.ts";
import { writeChildIdentity } from "../worktree/record.ts";
import { PI_SUBAGENTS_TOOL_NAMES } from "./tool-names.ts";

/**
 * The child side of a child worktree (plan decisions 6 and 13): the prompt
 * note, the `tool_call` guard, and the child's process identity. Only a
 * worktree child loads this module, through the dynamic import in
 * `worktree-child-hooks.ts`, so other children never pay for its Git, `ps`,
 * and record imports.
 *
 * The guard is a guardrail, not a sandbox. It reads tool inputs as text
 * (src/worktree/guard.ts): paths built at runtime, relative paths, shell
 * variables, and programs that write on their own get through, and Git hooks
 * and filters run outside it. It keeps a child that follows a parent path from
 * its task or transcript out of the parent checkout; it does not contain a
 * child that tries to escape.
 */

/**
 * How long one listing of the protected roots is used. A later check lists
 * the checkouts again, so a checkout added while the child runs (`git worktree
 * add` by the user or by another session) is protected within this time.
 * Child worktrees need no refresh: the worktree root that holds them is
 * protected as one folder. One listing is one `git worktree list` and a few
 * realpath calls, so the guard runs Git at most once per interval.
 */
export const PROTECTED_ROOTS_REFRESH_MS = 30_000;

/** `ls-tree` mode of a gitlink: in a child worktree, an empty folder whose content Git never saves. */
const GITLINK_MODE = "160000";

/** The env the launch gives a worktree child (src/launch/worktree-launch.ts). */
interface WorktreeChildSettings {
	/** The folder that holds every child worktree. */
	root: string;
	/** This child's worktree (its real path). */
	worktreePath: string;
	/** Top-level folder of the parent checkout the child hands back to. */
	parentRoot: string;
	/** The child's records folder, where `child.json` goes. */
	recordsFolder: string;
	/** The child branch, checked out in the worktree. */
	branch: string;
}

/** What blocks one tool call, in the result form of Pi's `tool_call` event. */
interface ToolCallBlock {
	block: true;
	reason: string;
}

export interface WorktreeChild {
	/** The system-prompt note, built once. */
	promptNote(): Promise<string>;
	/**
	 * Pi's block result for a call that names a protected path, else
	 * undefined. Rejects when the protected roots were never listed.
	 */
	checkToolCall(toolName: string, input: ToolCallEvent["input"]): Promise<ToolCallBlock | undefined>;
	/** Write `child.json`; returns the notice to show when the write failed. */
	recordIdentity(): Promise<string | undefined>;
}

interface WorktreeChildOptions {
	/** Milliseconds clock for the refresh interval. */
	now?: () => number;
	/** Lists every checkout of the repository in all its spellings (listProtectedRoots); tests count and hold the listings. */
	listCheckouts?: (worktreePath: string) => Promise<string[]>;
}

/**
 * The input as JSON data. Tool arguments are JSON: the model's parsed
 * arguments, validated against the tool's schema, or a script's arguments for
 * a nested call. JSON drops what names no path (`undefined` values a script
 * may pass); an input JSON cannot write (a cycle, a BigInt) throws, so the
 * call is blocked.
 */
function jsonInput(input: ToolCallEvent["input"]): GuardInput {
	const data: GuardInput = JSON.parse(JSON.stringify(input));

	return data;
}

function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** A required worktree value; the launch sets all of them together, so a blank one is a launch bug. */
function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
	const value = env[name]?.trim();

	if (!value) {
		throw new Error(`${name} is blank while PI_SUBAGENT_WORKTREE_PATH is set; the launch sets every worktree value`);
	}

	return value;
}

function readSettings(env: NodeJS.ProcessEnv): WorktreeChildSettings {
	return {
		root: requiredEnv(env, "PI_SUBAGENT_WORKTREE_ROOT"),
		worktreePath: requiredEnv(env, "PI_SUBAGENT_WORKTREE_PATH"),
		parentRoot: requiredEnv(env, "PI_SUBAGENT_WORKTREE_PARENT_ROOT"),
		recordsFolder: requiredEnv(env, "PI_SUBAGENT_WORKTREE_RECORDS"),
		branch: requiredEnv(env, "PI_SUBAGENT_WORKTREE_BRANCH"),
	};
}

/**
 * Gitlink folders of the worktree's HEAD: untracked nested repositories of the
 * parent (the launch snapshot records one with a commit as a gitlink) and
 * submodules, which child worktrees never initialize. Each is an empty folder
 * here, and what the child writes in it is never saved. A nested repository
 * without a commit is not in the snapshot, so it has no folder here at all.
 */
async function listUnsavedFolders(worktreePath: string): Promise<string[]> {
	const folders: string[] = [];

	for (const record of splitNul(await git(worktreePath, ["ls-tree", "-r", "-z", "--full-tree", "HEAD"]))) {
		const mode = record.slice(0, record.indexOf(" "));

		if (mode === GITLINK_MODE) folders.push(join(worktreePath, record.slice(record.indexOf("\t") + 1)));
	}

	return folders;
}

/** The note's line about unsaved folders; none when the worktree has no gitlink. */
function unsavedFoldersLines(folders: readonly string[] | Error): string[] {
	if (folders instanceof Error) {
		return [
			`- The folders whose content is never saved could not be listed (${folders.message}). Do not write into an empty folder that stands for another repository.`,
		];
	}

	if (folders.length === 0) return [];

	return [`- These folders are empty here, and nothing written in them is ever saved: ${folders.join(", ")}.`];
}

function formatPromptNote(settings: WorktreeChildSettings, folders: readonly string[] | Error): string {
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

async function buildGuard(settings: WorktreeChildSettings, listCheckouts: CheckoutLister): Promise<WorktreeGuard> {
	const { root, worktreePath } = settings;

	// Every checkout of the repository (the own worktree is one) and the folder of all child worktrees.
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

/** A guard whose protected roots are listed again when a check comes more than PROTECTED_ROOTS_REFRESH_MS after the last listing. */
function refreshingGuard(
	settings: WorktreeChildSettings,
	now: () => number,
	listCheckouts: CheckoutLister,
): () => Promise<WorktreeGuard> {
	let listed: { guard: WorktreeGuard; at: number } | undefined;
	let listing: Promise<WorktreeGuard> | undefined;

	const list = async (): Promise<WorktreeGuard> => {
		const at = now();
		const guard = await buildGuard(settings, listCheckouts);
		listed = { guard, at };

		return guard;
	};

	return async () => {
		if (listed && now() - listed.at <= PROTECTED_ROOTS_REFRESH_MS) return listed.guard;

		// Parallel tool calls share one listing.
		listing ??= list().finally(() => {
			listing = undefined;
		});

		try {
			return await listing;
		} catch (error) {
			// A failed refresh keeps the last listing, whose roots are still protected; the next check lists again.
			if (listed) return listed.guard;

			throw error;
		}
	};
}

/**
 * The child side of a worktree child, from the env the launch set. A blank
 * required value makes every method fail, so no tool call runs unguarded.
 */
export function createWorktreeChild(env: NodeJS.ProcessEnv, options: WorktreeChildOptions = {}): WorktreeChild {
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
	};
}
