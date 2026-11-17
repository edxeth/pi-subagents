import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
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
 * Git's fatal line for a folder outside every repository. The call runs with
 * `LC_ALL=C`, so gettext ignores `LANGUAGE` and the text is untranslated.
 * It is matched from the start of Git's first `fatal:` line, so a path that
 * quotes these words inside another error does not match.
 */
const NOT_A_REPOSITORY = /^fatal: not a git repository \(or any (of the parent directories|parent up to mount point)/;

/** Whether Git's stderr says that no repository holds the folder; warnings may come before the fatal line. */
function saysNotARepository(stderr: string): boolean {
	const fatal = stderr.split("\n").find((line) => line.startsWith("fatal: "));

	return fatal !== undefined && NOT_A_REPOSITORY.test(fatal);
}

/** Git's boolean words for "true", as `git config --type=bool` reads them. */
const GIT_TRUE = new Set(["1", "true", "yes", "on"]);

/**
 * The `GIT_CEILING_DIRECTORIES` entries as Git's discovery uses them
 * (`canonicalize_ceiling_entry` in Git's setup.c): relative entries are
 * dropped; entries before an empty entry are replaced by their real path, or
 * dropped when Git cannot resolve them; entries after an empty entry are kept
 * as written, minus one trailing slash, without resolving links or `.` and
 * `..`. An entry this function keeps but Git
 * would not could hide a damaged `.git` and let a launch fall back, so it
 * keeps nothing Git drops.
 */
async function ceilingDirectories(env: NodeJS.ProcessEnv): Promise<Set<string>> {
	const ceilings = new Set<string>();
	let afterEmptyEntry = false;

	for (const entry of (env.GIT_CEILING_DIRECTORIES ?? "").split(":")) {
		if (entry === "") afterEmptyEntry = true;
		else if (!isAbsolute(entry)) continue;
		// Git keeps these literally, without exactly one trailing slash; a form no real path matches never stops the walk.
		else if (afterEmptyEntry) ceilings.add(entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry);
		else {
			// oxlint-disable-next-line no-await-in-loop -- entries resolve in order; the empty-entry marker changes the rule for the rest
			const real = await realpath(entry).then(
				(path) => path,
				() => undefined,
			);

			// An entry that does not resolve is not an ancestor of an existing folder, so dropping it matches Git.
			if (real !== undefined) ceilings.add(real);
		}
	}

	return ceilings;
}

async function hasGitEntry(folder: string): Promise<boolean> {
	return lstat(join(folder, ".git")).then(
		() => true,
		() => false,
	);
}

/**
 * The nearest folder at or above `cwd` that holds a `.git` entry, searched
 * only where Git's own discovery searches: it stops before a
 * `GIT_CEILING_DIRECTORIES` entry and, unless `GIT_DISCOVERY_ACROSS_FILESYSTEM`
 * is true, at a filesystem boundary. Git said "not a git repository" for
 * `cwd`, so a `.git` found here is one Git does not recognize, for example
 * one whose HEAD is missing or damaged.
 */
async function findUnrecognizedGitFolder(cwd: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	const ceilings = await ceilingDirectories(env);
	const acrossFilesystems = GIT_TRUE.has((env.GIT_DISCOVERY_ACROSS_FILESYSTEM ?? "").trim().toLowerCase());
	let folder = await realpath(cwd);
	const device = (await stat(folder)).dev;

	for (;;) {
		// oxlint-disable-next-line no-await-in-loop -- each step decides whether Git's discovery goes one folder up
		if (await hasGitEntry(folder)) return folder;
		const parent = dirname(folder);

		if (parent === folder || ceilings.has(parent)) return undefined;

		// oxlint-disable-next-line no-await-in-loop -- see above
		if (!acrossFilesystems && (await stat(parent)).dev !== device) return undefined;
		folder = parent;
	}
}

/**
 * Describe the checkout that contains `cwd`. Fails with `folder-missing` when
 * the folder does not exist, with `not-a-repository` when Git finds no
 * repository at or above it, and with `repository-unreadable` when Git fails
 * for any other reason or does not recognize a `.git` its discovery reaches.
 */
export async function describeCheckout(cwd: string): Promise<Checkout> {
	if (!existsSync(cwd)) {
		throw new ChildWorktreeError("folder-missing", `the folder ${cwd} does not exist`);
	}

	const outcome = await runGit(cwd, ["rev-parse", "--show-toplevel"], { env: { LC_ALL: "C" } });

	if (outcome.status !== 0) {
		const detail = outcome.stderr.trim();

		const unrecognized = saysNotARepository(detail) ? await findUnrecognizedGitFolder(cwd, process.env) : undefined;

		if (saysNotARepository(detail) && unrecognized === undefined) {
			throw new ChildWorktreeError(
				"not-a-repository",
				`${cwd} is not inside a Git repository (git rev-parse: ${detail})`,
			);
		}

		if (unrecognized !== undefined) {
			throw new ChildWorktreeError(
				"repository-unreadable",
				`${join(unrecognized, ".git")} exists, but Git does not recognize it as a repository (for example, its HEAD is missing or damaged), so no child worktree can be made for ${cwd}; repair that repository first (\`git status\` in ${unrecognized} shows Git's error)`,
			);
		}

		throw new ChildWorktreeError(
			"repository-unreadable",
			`Git cannot read the repository of ${cwd} (git rev-parse: ${detail})`,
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

/** Longest title slug in an attempt branch; a longer slug is cut at its last word boundary. */
const TITLE_SLUG_LENGTH = 40;

/**
 * The launch title as lowercase ASCII words joined by `-`: accents are
 * dropped (`Ü` → `u`), every other character separates words, and the
 * result keeps whole words up to `TITLE_SLUG_LENGTH` (only a first word
 * longer than that is cut). Empty when the title
 * holds no ASCII letter or digit.
 */
function titleSlug(title: string): string {
	const words = title
		.normalize("NFKD")
		.replace(/\p{M}/gu, "")
		.toLowerCase()
		.split(/[^a-z0-9]+/)
		.filter((word) => word !== "");

	let slug = "";

	for (const word of words) {
		const next = slug === "" ? word : `${slug}-${word}`;

		if (next.length > TITLE_SLUG_LENGTH) return slug || word.slice(0, TITLE_SLUG_LENGTH);
		slug = next;
	}

	return slug;
}

/**
 * The branch of LLM-as-a-Verifier attempt `index` (1-based) of a run:
 * `verifier/<title slug>-<run suffix>/attempt-<i>`. The slug is made from the
 * launch title (`run` when the title gives none), and the suffix is the
 * random last part of the run id, which keeps two runs with one title apart
 * and ties the branch to its run.
 */
export function vfAttemptBranchName(run: { id: string; title: string }, index: number): string {
	return `verifier/${titleSlug(run.title) || "run"}-${runSuffix(run.id)}/attempt-${index}`;
}

/** The random last part of a run id, made valid for a ref. */
function runSuffix(runId: string): string {
	return safeNameSegment(runId.slice(runId.lastIndexOf("-") + 1), "run");
}

/**
 * Whether `branch` is the name of attempt `index` of run `runId`: the current
 * `vfAttemptBranchName` form with any title, or `pi-subagents/vf/<run>/w<i>`,
 * the name a version-4 run started before the title naming still records.
 */
export function isVfAttemptBranchOf(branch: string, runId: string, index: number): boolean {
	const legacy = `pi-subagents/vf/${safeNameSegment(runId.replace(/^vf-/, ""), "run")}/w${index}`;

	return (
		branch === legacy || (branch.startsWith("verifier/") && branch.endsWith(`-${runSuffix(runId)}/attempt-${index}`))
	);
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
