import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { lstat, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { getCacheRoot } from "../cache-paths.ts";
import { launchedWorktreeRoot } from "../launch-contract/child-launch-env.ts";
import { ChildWorktreeError } from "./errors.ts";
import { git, runGit, splitNul, stripFinalNewline } from "./git.ts";

export interface Checkout {
	topLevel: string;
	commonDir: string;
	relativePath: string;
}

const SHORT_HEX_LENGTH = 12;

const BRANCH_NAMESPACE = "pi-subagents";

const NOT_A_REPOSITORY = /^fatal: not a git repository \(or any (of the parent directories|parent up to mount point)/;

function saysNotARepository(stderr: string) {
	const fatal = stderr.split("\n").find((line) => line.startsWith("fatal: "));

	return fatal !== undefined && NOT_A_REPOSITORY.test(fatal);
}

const GIT_TRUE = new Set(["1", "true", "yes", "on"]);

async function ceilingDirectoriesAsGitCanonicalizesThem(env: NodeJS.ProcessEnv) {
	const ceilings = new Set<string>();
	let afterEmptyEntry = false;

	for (const entry of (env.GIT_CEILING_DIRECTORIES ?? "").split(":")) {
		if (entry === "") afterEmptyEntry = true;
		else if (!isAbsolute(entry)) continue;
		else if (afterEmptyEntry) ceilings.add(entry.length > 1 && entry.endsWith("/") ? entry.slice(0, -1) : entry);
		else {
			// oxlint-disable-next-line no-await-in-loop -- entries resolve in order; the empty-entry marker changes the rule for the rest
			const real = await realpath(entry).then(
				(path) => path,
				() => undefined,
			);

			if (real !== undefined) ceilings.add(real);
		}
	}

	return ceilings;
}

async function hasGitEntry(folder: string) {
	return lstat(join(folder, ".git")).then(
		() => true,
		() => false,
	);
}

async function findUnrecognizedGitFolder(cwd: string, env: NodeJS.ProcessEnv) {
	const ceilings = await ceilingDirectoriesAsGitCanonicalizesThem(env);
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

export async function describeCheckout(cwd: string) {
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

	const commonDir = stripFinalNewline(await git(cwd, ["rev-parse", "--git-common-dir"]));
	const prefix = stripFinalNewline(await git(cwd, ["rev-parse", "--show-prefix"]));

	return {
		topLevel: await realpath(stripFinalNewline(outcome.stdout)),
		commonDir: await realpath(resolve(cwd, commonDir)),
		relativePath: prefix.replace(/\/$/, ""),
	};
}

export const WORKTREE_DIR_ENV = "PI_SUBAGENT_WORKTREE_DIR";

export function resolveWorktreeRoot(env: NodeJS.ProcessEnv = process.env) {
	const override = env[WORKTREE_DIR_ENV]?.trim();

	return override ? resolve(override) : join(getCacheRoot(env), "worktrees");
}

export function launchWorktreeRoot() {
	return resolve(launchedWorktreeRoot() ?? resolveWorktreeRoot(process.env));
}

// WARNING: a session that inherited its worktree root launched its children there, so both roots can hold worktrees of this session's repository.
export function knownWorktreeRoots() {
	return [...new Set([resolveWorktreeRoot(), launchWorktreeRoot()])];
}

function safeNameSegment(name: string, fallback: string) {
	let segment = name.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/\.{2,}/g, ".");
	let before = "";

	while (segment !== before) {
		before = segment;
		segment = segment.replace(/^[.-]+|[.-]+$/g, "").replace(/(\.lock)+$/, "");
	}

	return segment || fallback;
}

export function repositoryKey(commonDir: string) {
	const name = basename(commonDir) === ".git" ? basename(dirname(commonDir)) : basename(commonDir, ".git");
	const hash = createHash("sha256").update(commonDir).digest("hex").slice(0, SHORT_HEX_LENGTH);

	return `${safeNameSegment(name, "repo")}-${hash}`;
}

export function childWorktreePath(root: string, repositoryKeyName: string, childId: string) {
	return join(root, repositoryKeyName, childId);
}

export function childBranchName(agent: string, childId: string) {
	return `${BRANCH_NAMESPACE}/${safeNameSegment(agent, "agent")}/${childId}`;
}

const TITLE_SLUG_LENGTH = 40;

function titleSlug(title: string) {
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

const VF_ATTEMPT_BRANCH_PREFIX = "verifier/";

export function vfAttemptBranchName(run: { id: string; title: string }, index: number) {
	return `${VF_ATTEMPT_BRANCH_PREFIX}${titleSlug(run.title) || "run"}${vfAttemptBranchEnding(run.id, index)}`;
}

function vfAttemptBranchEnding(runId: string, index: number) {
	return `-${safeNameSegment(runId.slice(runId.lastIndexOf("-") + 1), "run")}/attempt-${index}`;
}

export function isVfAttemptBranchOf(branch: string, runId: string, index: number) {
	const version4AttemptBranch = `pi-subagents/vf/${safeNameSegment(runId.replace(/^vf-/, ""), "run")}/w${index}`;

	return (
		branch === version4AttemptBranch ||
		(branch.startsWith(VF_ATTEMPT_BRANCH_PREFIX) && branch.endsWith(vfAttemptBranchEnding(runId, index)))
	);
}

export function rescueBranchName(childBranch: string, n: number) {
	return `${childBranch}-rescue-${n}`;
}

export function shortChildId(sessionId: string) {
	const hex = sessionId.replace(/[^0-9a-fA-F]/g, "").toLowerCase();

	if (hex.length < SHORT_HEX_LENGTH) {
		throw new Error(`child session id must hold at least ${SHORT_HEX_LENGTH} hex digits, got "${sessionId}"`);
	}

	return hex.slice(0, SHORT_HEX_LENGTH);
}

function splitAtNearestExisting(path: string) {
	const missing: string[] = [];
	let existing = resolve(path);

	while (!existsSync(existing) && dirname(existing) !== existing) {
		missing.unshift(basename(existing));
		existing = dirname(existing);
	}

	return { existing, missing };
}

export async function realpathOfNearestExisting(path: string) {
	const { existing, missing } = splitAtNearestExisting(path);

	return join(await realpath(existing), ...missing);
}

function realpathOfNearestExistingSync(path: string) {
	const { existing, missing } = splitAtNearestExisting(path);

	return join(realpathSync.native(existing), ...missing);
}

export function isNormalizedAbsolutePath(path: string) {
	return isAbsolute(path) && normalize(path) === path && (path === sep || !path.endsWith(sep));
}

export function isWithin(path: string, folder: string) {
	return path === folder || path.startsWith(folder.endsWith(sep) ? folder : folder + sep);
}

// WARNING: compare physical paths only: a cwd spelled inside the worktree can be a link to a folder outside it.
export function isPhysicallyWithin(path: string, folder: string) {
	return isWithin(realpathOfNearestExistingSync(path), realpathOfNearestExistingSync(folder));
}

interface Registration {
	path: string;
	branchRef: string | undefined;
}

export async function listRegistrations(cwd: string) {
	const registrations: Registration[] = [];

	for (const line of splitNul(await git(cwd, ["worktree", "list", "--porcelain", "-z"]))) {
		const current = registrations.at(-1);

		if (line.startsWith("worktree "))
			registrations.push({ path: line.slice("worktree ".length), branchRef: undefined });
		else if (current && line.startsWith("branch ")) current.branchRef = line.slice("branch ".length);
	}

	return registrations;
}

export async function listRepositoryCheckouts(cwd: string) {
	return (await listRegistrations(cwd)).map((registration) => registration.path);
}

async function findCheckoutHolding(folder: string, checkouts: readonly string[]) {
	const realFolder = await realpathOfNearestExisting(folder);

	for (const checkout of checkouts) {
		// oxlint-disable-next-line no-await-in-loop -- one realpath at a time names the first checkout found
		if (isWithin(realFolder, await realpathOfNearestExisting(checkout))) return checkout;
	}

	return undefined;
}

type RepositoryCheckoutHolding =
	| { kind: "none" }
	| { kind: "checkout"; checkout: string }
	| { kind: "hidden-repository"; gitFolder: string };

export async function findRepositoryCheckoutHolding(folder: string, cwd: string) {
	try {
		await describeCheckout(cwd);
	} catch (error) {
		if (!(error instanceof ChildWorktreeError) || error.code !== "not-a-repository") throw error;

		// WARNING: a child may run where Git does see the enclosing checkout (its cwd at the top level), so a ceiling that hides it from this process proves nothing.
		const { GIT_CEILING_DIRECTORIES: _ceiling, ...withoutCeiling } = process.env;
		const gitFolder = await findUnrecognizedGitFolder(cwd, withoutCeiling);

		return (
			gitFolder === undefined ? { kind: "none" } : { kind: "hidden-repository", gitFolder }
		) satisfies RepositoryCheckoutHolding;
	}

	const checkout = await findCheckoutHolding(folder, await listRepositoryCheckouts(cwd));

	return (
		checkout === undefined ? { kind: "none" } : { kind: "checkout", checkout }
	) satisfies RepositoryCheckoutHolding;
}

export async function assertWorktreeRootOutsideCheckouts(root: string, checkouts: readonly string[]) {
	const checkout = await findCheckoutHolding(root, checkouts);

	if (checkout === undefined) return;

	throw new ChildWorktreeError(
		"root-inside-checkout",
		`the worktree root ${root} is inside the checkout ${checkout}; set ${WORKTREE_DIR_ENV} to a folder outside every checkout of the repository`,
	);
}

export async function pathForms(path: string, home: string = homedir()) {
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

export async function listProtectedRoots(cwd: string, home: string = homedir()) {
	const roots = new Set<string>();

	for (const checkout of await listRepositoryCheckouts(cwd)) {
		// oxlint-disable-next-line no-await-in-loop -- the order of the roots follows the order of the checkouts
		for (const form of await pathForms(checkout, home)) roots.add(form);
	}

	return [...roots];
}

export async function protectedRootsOf(cwd: string, worktreeRoot: string) {
	return [...(await listProtectedRoots(cwd)), ...(await pathForms(worktreeRoot))];
}
