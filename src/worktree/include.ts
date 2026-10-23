import { constants, existsSync, type Stats } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readlink, realpath, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { git, splitNul } from "./git.ts";
import { isWithin, realpathOfNearestExisting } from "./paths.ts";

/**
 * Copies of the ignored files a parent checkout lists in `.worktreeinclude`
 * (decision 12): files such as `.env` or `node_modules` that the launch
 * snapshot leaves out because Git ignores them. Copies stay ignored in the
 * child worktree, so they are disposable and never captured. No Pi imports:
 * the detached verifier supervisor loads this module.
 *
 * On failure the copies made so far stay in place; the caller removes the
 * whole worktree it was preparing.
 */

/** The list file at the parent checkout's top level, in gitignore syntax. */
const INCLUDE_LIST_FILE = ".worktreeinclude";

/** Copies in flight at once: enough to overlap file system latency, few enough to stay far below open-file limits. */
const COPY_BATCH_SIZE = 32;

/** Links followed for one path before it counts as a loop; Linux's `MAXSYMLINKS`. */
const MAX_LINK_HOPS = 40;

/** Every permission bit, including setuid, setgid, and sticky. */
const PERMISSION_BITS = 0o7777;

export interface IncludeCopyOptions {
	/** Top-level folder of the parent checkout, which holds `.worktreeinclude`. */
	parentRoot: string;
	/** Top-level folder of the child worktree that receives the copies. */
	worktreePath: string;
	/** Folders a copied link must not resolve into (decision 13); the child worktree itself is exempt. */
	protectedRoots: readonly string[];
}

/** One listed entry, read from the parent checkout before anything is written. */
type PlannedCopy =
	| { kind: "file"; relativePath: string; mode: number }
	| { kind: "link"; relativePath: string; linkText: string };

/**
 * Relative paths of the untracked files that `.worktreeinclude` lists and
 * Git ignores, one per file: without `--directory` neither listing collapses
 * folders, so a listed file inside an ignored folder survives the intersection.
 */
async function listIncludedFiles(parentRoot: string): Promise<string[]> {
	const listed = splitNul(await git(parentRoot, ["ls-files", "-z", "-o", "-i", `--exclude-from=${INCLUDE_LIST_FILE}`]));
	const ignored = new Set(splitNul(await git(parentRoot, ["ls-files", "-z", "-o", "-i", "--exclude-standard"])));

	return listed.filter((path) => ignored.has(path));
}

async function readSource<T>(source: string, read: () => Promise<T>): Promise<T> {
	try {
		return await read();
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);

		throw new ChildWorktreeError(
			"include-unreadable",
			`cannot read ${source}, which ${INCLUDE_LIST_FILE} lists for the child worktree: ${detail}`,
		);
	}
}

/** Run `task` over `items` with at most COPY_BATCH_SIZE calls in flight; results keep the order of `items`. */
async function inBatches<T, R>(items: readonly T[], task: (item: T) => Promise<R>): Promise<R[]> {
	const results: R[] = [];

	for (let start = 0; start < items.length; start += COPY_BATCH_SIZE) {
		// Batches run one after another so at most COPY_BATCH_SIZE calls are in flight.
		// oxlint-disable-next-line no-await-in-loop
		results.push(...(await Promise.all(items.slice(start, start + COPY_BATCH_SIZE).map(task))));
	}

	return results;
}

/**
 * Read what one listed entry is: a link with its target text, a readable
 * regular file with its mode, or undefined for an entry that is not copied.
 */
async function planCopy(parentRoot: string, relativePath: string): Promise<PlannedCopy | undefined> {
	// Git lists an untracked nested repository as one folder ending in `/` and never
	// descends into it. Its copy would hold a `.git` folder, which keeps the worktree
	// from ever being removed (decision 8), so it is not copied.
	if (relativePath.endsWith("/")) return undefined;

	const source = join(parentRoot, relativePath);
	const stats: Stats = await readSource(source, () => lstat(source));

	if (stats.isSymbolicLink()) {
		return { kind: "link", relativePath, linkText: await readSource(source, () => readlink(source)) };
	}

	if (!stats.isFile()) return undefined;

	await readSource(source, () => access(source, constants.R_OK));

	return { kind: "file", relativePath, mode: stats.mode & PERMISSION_BITS };
}

/**
 * Fail before the first write when any destination is taken: an existing entry
 * at the destination, or a folder on the way to it that is a link or not a
 * folder. `mkdir` and `copyFile` follow links, so a link on the way (one the
 * child branch tracks, say) would redirect the copy, possibly into the parent
 * checkout.
 */
async function rejectDestinationConflicts(worktreePath: string, plans: readonly PlannedCopy[]): Promise<void> {
	const folders = new Set<string>();
	const conflicts = new Set<string>();

	for (const { relativePath } of plans) {
		// Git separates path components with `/` on every platform.
		const parts = relativePath.split("/");
		let reachable = true;

		for (let depth = 1; depth < parts.length && reachable; depth += 1) {
			const folder = join(worktreePath, ...parts.slice(0, depth));

			if (folders.has(folder)) continue;

			// Sequential on purpose: each check depends on the folder above it, and checked folders are cached.
			// oxlint-disable-next-line no-await-in-loop
			const stats = await lstatIfPresent(folder);

			if (stats === undefined) reachable = false;
			else if (stats.isDirectory()) folders.add(folder);
			else {
				conflicts.add(`${folder} (${stats.isSymbolicLink() ? "a link" : "not a folder"})`);
				reachable = false;
			}
		}

		const target = join(worktreePath, relativePath);

		// oxlint-disable-next-line no-await-in-loop
		if (reachable && (await lstatIfPresent(target)) !== undefined) conflicts.add(`${target} (already exists)`);
	}

	if (conflicts.size > 0) {
		throw new ChildWorktreeError(
			"include-destination-conflict",
			`the child worktree already holds entries where ${INCLUDE_LIST_FILE} copies must go, so nothing was copied: ${[...conflicts].join("; ")}`,
		);
	}
}

/**
 * Copy one planned entry. A link is recreated with the same target text, so
 * relative links such as `node_modules/.bin/*` keep working; a regular file
 * is cloned where the file system supports it and keeps its mode. Neither
 * replaces an existing entry in the worktree.
 */
async function copyEntry(parentRoot: string, worktreePath: string, plan: PlannedCopy): Promise<void> {
	const target = join(worktreePath, plan.relativePath);
	await mkdir(dirname(target), { recursive: true });

	if (plan.kind === "link") {
		await symlink(plan.linkText, target);

		return;
	}

	await copyFile(join(parentRoot, plan.relativePath), target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
	await chmod(target, plan.mode);
}

async function lstatIfPresent(path: string): Promise<Stats | undefined> {
	try {
		return await lstat(path);
	} catch (error) {
		// A missing component, or one below a file, means the path does not exist.
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return undefined;
		}

		throw error;
	}
}

function pathComponents(path: string): string[] {
	return path.split(sep).filter((part) => part !== "");
}

/**
 * Resolve a path the way the operating system would, without requiring it to
 * exist (`realpath` cannot follow a dangling link): walk it component by
 * component, follow each link met on the way, apply `..` to the folder reached
 * so far, and resolve a missing tail lexically. Returns every place the walk
 * passes through: each link met (starting with the path itself when it is a
 * link) and the final location.
 */
async function resolutionTrail(path: string): Promise<string[]> {
	const trail: string[] = [];
	const root = parse(path).root;
	let current = root;
	let pending = pathComponents(path);
	let hops = 0;

	while (pending.length > 0) {
		const [part, ...rest] = pending;
		pending = rest;

		if (part === ".") continue;

		if (part === "..") {
			current = dirname(current);
			continue;
		}

		const candidate = join(current, part);
		// Sequential by nature: each step depends on the folder the previous one reached.
		// oxlint-disable-next-line no-await-in-loop
		const stats = await lstatIfPresent(candidate);

		if (stats === undefined) {
			trail.push(resolve(candidate, ...pending));

			return trail;
		}

		if (!stats.isSymbolicLink()) {
			current = candidate;
			continue;
		}

		hops += 1;

		if (hops > MAX_LINK_HOPS) {
			throw new ChildWorktreeError(
				"include-link-escapes",
				`the link ${path} copied for ${INCLUDE_LIST_FILE} cannot be resolved: it passes more than ${MAX_LINK_HOPS} links (a link loop)`,
			);
		}

		trail.push(candidate);
		// oxlint-disable-next-line no-await-in-loop
		const linkText = await readlink(candidate);
		pending = [...pathComponents(linkText), ...pending];

		if (isAbsolute(linkText)) current = root;
	}

	trail.push(current);

	return trail;
}

/** A trail location in its canonical spelling: the real path of its folder plus its own name, so a link is not followed again. */
async function canonicalLocation(location: string): Promise<string> {
	const folder = dirname(location);

	return folder === location ? location : join(await realpathOfNearestExisting(folder), basename(location));
}

/** Both spellings of each absolute protected root: as given and as its real path. `~/` forms never appear in link targets. */
async function protectedRootSpellings(protectedRoots: readonly string[]): Promise<string[]> {
	const spellings = new Set<string>();

	for (const root of protectedRoots) {
		if (!isAbsolute(root)) continue;
		spellings.add(root);
		// Sequential on purpose: a handful of roots, and a deterministic order.
		// oxlint-disable-next-line no-await-in-loop
		spellings.add(await realpathOfNearestExisting(root));
	}

	return [...spellings];
}

/**
 * Fail when any copied link resolves into a protected root, from its new place
 * in the worktree, through its whole link chain, whether or not the final
 * target exists. A chain that only passes through a protected root fails too:
 * the content there decides where it ends.
 */
async function rejectEscapingLinks(options: IncludeCopyOptions, links: readonly string[]): Promise<void> {
	const ownWorktree = await realpath(options.worktreePath);
	const roots = await protectedRootSpellings(options.protectedRoots);
	const escapes: string[] = [];

	for (const relativePath of links) {
		const linkPath = join(options.worktreePath, relativePath);
		// Sequential on purpose: the error lists escaping links in copy order.
		// oxlint-disable-next-line no-await-in-loop
		const trail = await resolutionTrail(join(ownWorktree, relativePath));

		for (const location of trail) {
			// oxlint-disable-next-line no-await-in-loop
			const canonical = await canonicalLocation(location);

			if (isWithin(canonical, ownWorktree)) continue;

			const root = roots.find((candidate) => isWithin(canonical, candidate));

			if (root !== undefined) {
				escapes.push(`${linkPath} (resolves to ${canonical}, inside ${root})`);
				break;
			}
		}
	}

	if (escapes.length > 0) {
		throw new ChildWorktreeError(
			"include-link-escapes",
			`links copied for ${INCLUDE_LIST_FILE} resolve into a protected checkout: ${escapes.join("; ")}`,
		);
	}
}

/** Untracked entries of `git status --porcelain -z`; a rename or copy record is followed by its source path. */
function untrackedPaths(statusOutput: string): string[] {
	const records = splitNul(statusOutput);
	const untracked: string[] = [];

	for (let index = 0; index < records.length; index += 1) {
		const record = records[index];

		if (record.startsWith("?? ")) untracked.push(record.slice(3));

		if (record[0] === "R" || record[0] === "C") index += 1;
	}

	return untracked;
}

async function rejectUntrackedCopies(worktreePath: string): Promise<void> {
	const status = await git(worktreePath, [
		"status",
		"--porcelain",
		"--untracked-files=all",
		"--ignore-submodules=none",
		"-z",
	]);

	const untracked = untrackedPaths(status);

	if (untracked.length > 0) {
		throw new ChildWorktreeError(
			"include-untracked",
			`copies made for ${INCLUDE_LIST_FILE} show as untracked in the child worktree ${worktreePath}, so a capture would save them: ${untracked.join(", ")}`,
		);
	}
}

/**
 * Copy the ignored files `.worktreeinclude` lists from the parent checkout into
 * the child worktree; returns the copied relative paths. Every source is read
 * and every destination checked before the first write. Fails with
 * `include-unreadable`, `include-destination-conflict`,
 * `include-link-escapes`, or `include-untracked`.
 */
export async function copyWorktreeIncludes(options: IncludeCopyOptions): Promise<string[]> {
	if (!existsSync(join(options.parentRoot, INCLUDE_LIST_FILE))) return [];

	const paths = await listIncludedFiles(options.parentRoot);
	const plans: PlannedCopy[] = [];

	for (const plan of await inBatches(paths, (path) => planCopy(options.parentRoot, path))) {
		if (plan !== undefined) plans.push(plan);
	}

	if (plans.length === 0) return [];

	await rejectDestinationConflicts(options.worktreePath, plans);
	await inBatches(plans, (plan) => copyEntry(options.parentRoot, options.worktreePath, plan));
	const copied = plans.map((plan) => plan.relativePath);
	const links = plans.flatMap((plan) => (plan.kind === "link" ? [plan.relativePath] : []));

	await rejectEscapingLinks(options, links);
	await rejectUntrackedCopies(options.worktreePath);

	return copied;
}
