import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { getAgentConfigDir } from "../agents/config-dir.ts";
import { ChildWorktreeError } from "./errors.ts";
import { git, runGit, splitNul, stripFinalNewline } from "./git.ts";

/**
 * Where child worktrees live and how their folders, branches, and the
 * checkouts they must stay out of are named. No Pi imports: the detached
 * verifier supervisor loads this module.
 */

/** A Git working tree seen from one folder inside it. */
export interface Checkout {
	/** Real path of the working tree's top-level folder. */
	topLevel: string;
	/** Real path of the Git common dir, shared by every worktree of the repository. */
	commonDir: string;
	/** The folder's path below `topLevel`; empty at the top level, no trailing separator. */
	relativePath: string;
}

/** Length of the repository hash and of a short child id: 48 bits, which rules out collisions in one agent dir. */
const SHORT_HEX_LENGTH = 12;

const BRANCH_NAMESPACE = "pi-subagents";

/**
 * Describe the checkout that contains `cwd`. Fails with `not-a-repository`
 * when the folder is missing or not inside a Git working tree.
 */
export async function describeCheckout(cwd: string): Promise<Checkout> {
	if (!existsSync(cwd)) {
		throw new ChildWorktreeError(
			"not-a-repository",
			`${cwd} is not inside a Git repository: the folder does not exist`,
		);
	}

	const outcome = await runGit(cwd, ["rev-parse", "--show-toplevel"]);

	if (outcome.status !== 0) {
		throw new ChildWorktreeError(
			"not-a-repository",
			`${cwd} is not inside a Git repository (git rev-parse: ${outcome.stderr.trim()})`,
		);
	}

	// One answer per call: `rev-parse` separates answers with newlines, which paths may contain.
	const commonDir = stripFinalNewline(await git(cwd, ["rev-parse", "--git-common-dir"]));
	const prefix = stripFinalNewline(await git(cwd, ["rev-parse", "--show-prefix"]));

	return {
		topLevel: await realpath(stripFinalNewline(outcome.stdout)),
		// Git prints the common dir relative to the folder it ran in (`.git` at the top level).
		commonDir: await realpath(resolve(cwd, commonDir)),
		relativePath: prefix.replace(/\/$/, ""),
	};
}

/** The folder under which child worktrees are created: `PI_SUBAGENT_WORKTREE_DIR`, else `<agent dir>/worktrees`. */
export function resolveWorktreeRoot(env: NodeJS.ProcessEnv = process.env): string {
	const override = env.PI_SUBAGENT_WORKTREE_DIR?.trim();

	return override ? resolve(override) : join(getAgentConfigDir(env), "worktrees");
}

/**
 * A name safe for a folder or a branch component: ASCII letters, digits, `.`,
 * `_`, `-`, with no leading dot or dash, no trailing dot, and no `.lock`
 * suffix. Stripping repeats until nothing changes, because removing one
 * forbidden ending can expose another (`x.lock.` → `x.lock` → `x`).
 */
function safeNameSegment(name: string, fallback: string): string {
	let segment = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".");
	let before = "";

	while (segment !== before) {
		before = segment;
		segment = segment.replace(/^[.-]+|[.-]+$/g, "").replace(/(\.lock)+$/, "");
	}

	return segment || fallback;
}

/**
 * `<repo>-<hash>`: the repository's folder name plus a hash of its common
 * dir's real path, so two repositories with one name get separate folders
 * and every worktree of one repository shares its folder.
 */
export function repositoryKey(commonDir: string): string {
	const name = basename(commonDir) === ".git" ? basename(dirname(commonDir)) : basename(commonDir, ".git");
	const hash = createHash("sha256").update(commonDir).digest("hex").slice(0, SHORT_HEX_LENGTH);

	return `${safeNameSegment(name, "repo")}-${hash}`;
}

export function childWorktreePath(root: string, repositoryKeyName: string, childId: string): string {
	return join(root, repositoryKeyName, childId);
}

/** The child branch `pi-subagents/<agent>/<child id>`, with the agent name made valid for a ref. */
export function childBranchName(agent: string, childId: string): string {
	return `${BRANCH_NAMESPACE}/${safeNameSegment(agent, "agent")}/${childId}`;
}

/**
 * The branch of LLM-as-a-Verifier attempt `index` (1-based) of run `runId`:
 * `pi-subagents/vf/<run>/w<i>`. The run id's leading `vf-` is dropped, so
 * the name carries "vf" once, and the rest is made valid for a ref.
 */
export function vfAttemptBranchName(runId: string, index: number): string {
	return `${BRANCH_NAMESPACE}/vf/${safeNameSegment(runId.replace(/^vf-/, ""), "run")}/w${index}`;
}

/** The rescue branch `pi-subagents/<agent>/<child id>-rescue-<n>`, which saves a capture made while the child was off its child branch. */
export function rescueBranchName(agent: string, childId: string, n: number): string {
	return `${childBranchName(agent, childId)}-rescue-${n}`;
}

/** The short form of a child session id used in folder and branch names: its first 12 hex digits. */
export function shortChildId(sessionId: string): string {
	const hex = sessionId.replace(/[^0-9a-fA-F]/g, "").toLowerCase();

	if (hex.length < SHORT_HEX_LENGTH) {
		throw new Error(`child session id must hold at least ${SHORT_HEX_LENGTH} hex digits, got "${sessionId}"`);
	}

	return hex.slice(0, SHORT_HEX_LENGTH);
}

/** Real path of `path`, resolving the nearest existing ancestor when the path itself does not exist yet. */
export async function realpathOfNearestExisting(path: string): Promise<string> {
	const absolute = resolve(path);
	const missing: string[] = [];
	let existing = absolute;

	while (!existsSync(existing)) {
		const parent = dirname(existing);

		if (parent === existing) return absolute;
		missing.unshift(basename(existing));
		existing = parent;
	}

	return join(await realpath(existing), ...missing);
}

/** Whether `path` is `folder` or lies below it, compared at path boundaries (`/a/bc` is not within `/a/b`). */
export function isWithin(path: string, folder: string): boolean {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

/** Every checkout of the repository that contains `cwd`, as `git worktree list` records them. */
export async function listRepositoryCheckouts(cwd: string): Promise<string[]> {
	const output = await git(cwd, ["worktree", "list", "--porcelain", "-z"]);
	const checkouts: string[] = [];

	for (const record of splitNul(output)) {
		if (record.startsWith("worktree ")) checkouts.push(record.slice("worktree ".length));
	}

	return checkouts;
}

/**
 * Fail when the worktree root lies inside any checkout of the repository:
 * child worktrees there would show up in the parent's status and snapshots.
 */
export async function assertWorktreeRootOutsideCheckouts(root: string, checkouts: readonly string[]): Promise<void> {
	const realRoot = await realpathOfNearestExisting(root);

	for (const checkout of checkouts) {
		// Sequential on purpose: one realpath at a time keeps the error deterministic.
		// oxlint-disable-next-line no-await-in-loop
		const realCheckout = await realpathOfNearestExisting(checkout);

		if (isWithin(realRoot, realCheckout)) {
			throw new ChildWorktreeError(
				"root-inside-checkout",
				`the worktree root ${root} is inside the checkout ${checkout}; set PI_SUBAGENT_WORKTREE_DIR to a folder outside every checkout of the repository`,
			);
		}
	}
}

/**
 * The forms a path can take in text: as given, its real path, and both as
 * `~/...` when under `home` in either of its spellings (the home folder
 * itself may be a link, while Git records real paths).
 */
export async function pathForms(path: string, home: string = homedir()): Promise<string[]> {
	const spelled = [path, await realpathOfNearestExisting(path)];
	const homes = [home, await realpathOfNearestExisting(home)];
	const forms = new Set<string>(spelled);

	for (const form of spelled) {
		for (const homeForm of homes) {
			if (!isAbsolute(form) || !isWithin(form, homeForm)) continue;
			forms.add(form === homeForm ? "~" : `~/${relative(homeForm, form)}`);
		}
	}

	return [...forms];
}

/**
 * Every form of every checkout of the repository that contains `cwd`: the
 * roots a worktree child must not write to.
 */
export async function listProtectedRoots(cwd: string, home: string = homedir()): Promise<string[]> {
	const roots = new Set<string>();

	for (const checkout of await listRepositoryCheckouts(cwd)) {
		// Sequential on purpose: the order of the roots follows the order of the checkouts.
		// oxlint-disable-next-line no-await-in-loop
		for (const form of await pathForms(checkout, home)) roots.add(form);
	}

	return [...roots];
}
