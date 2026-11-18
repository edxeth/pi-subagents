import { constants, existsSync, type Stats } from "node:fs";
import { access, chmod, copyFile, lstat, mkdir, readlink, realpath, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, parse, resolve, sep } from "node:path";
import { ChildWorktreeError } from "./errors.ts";
import { git, splitNul } from "./git.ts";
import { isWithin, realpathOfNearestExisting } from "./paths.ts";

const INCLUDE_LIST_FILE = ".worktreeinclude";

const COPY_BATCH_SIZE = 32;

const LINUX_MAXSYMLINKS = 40;

const PERMISSION_BITS = 0o7777;

export interface IncludeCopyOptions {
	parentRoot: string;
	worktreePath: string;
	protectedRoots: readonly string[];
}

type PlannedCopy =
	| { kind: "file"; relativePath: string; mode: number }
	| { kind: "link"; relativePath: string; linkText: string };

async function listIncludedFiles(parentRoot: string) {
	const listed = splitNul(await git(parentRoot, ["ls-files", "-z", "-o", "-i", `--exclude-from=${INCLUDE_LIST_FILE}`]));
	const ignored = new Set(splitNul(await git(parentRoot, ["ls-files", "-z", "-o", "-i", "--exclude-standard"])));

	return listed.filter((path) => ignored.has(path));
}

async function readSource<T>(source: string, read: () => Promise<T>) {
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

async function inBatches<T, R>(items: readonly T[], task: (item: T) => Promise<R>) {
	const results: R[] = [];

	for (let start = 0; start < items.length; start += COPY_BATCH_SIZE) {
		// oxlint-disable-next-line no-await-in-loop -- batches run one after another, so at most COPY_BATCH_SIZE calls are in flight
		results.push(...(await Promise.all(items.slice(start, start + COPY_BATCH_SIZE).map(task))));
	}

	return results;
}

async function planCopy(parentRoot: string, relativePath: string) {
	const isUntrackedNestedRepository = relativePath.endsWith("/");

	if (isUntrackedNestedRepository) return undefined;

	const source = join(parentRoot, relativePath);
	const stats: Stats = await readSource(source, () => lstat(source));

	if (stats.isSymbolicLink()) {
		return {
			kind: "link",
			relativePath,
			linkText: await readSource(source, () => readlink(source)),
		} satisfies PlannedCopy;
	}

	if (!stats.isFile()) return undefined;

	await readSource(source, () => access(source, constants.R_OK));

	return { kind: "file", relativePath, mode: stats.mode & PERMISSION_BITS } satisfies PlannedCopy;
}

async function rejectDestinationConflicts(worktreePath: string, plans: readonly PlannedCopy[]) {
	const folders = new Set<string>();
	const conflicts = new Set<string>();

	for (const { relativePath } of plans) {
		const parts = relativePath.split("/");
		let reachable = true;

		for (let depth = 1; depth < parts.length && reachable; depth += 1) {
			const folder = join(worktreePath, ...parts.slice(0, depth));

			if (folders.has(folder)) continue;

			// oxlint-disable-next-line no-await-in-loop -- each check depends on the folder above it, and checked folders are cached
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

async function copyEntry(parentRoot: string, worktreePath: string, plan: PlannedCopy) {
	const target = join(worktreePath, plan.relativePath);
	await mkdir(dirname(target), { recursive: true });

	if (plan.kind === "link") {
		await symlink(plan.linkText, target);

		return;
	}

	await copyFile(join(parentRoot, plan.relativePath), target, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL);
	await chmod(target, plan.mode);
}

async function lstatIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return undefined;
		}

		throw error;
	}
}

function pathComponents(path: string) {
	return path.split(sep).filter((part) => part !== "");
}

async function resolutionTrail(path: string) {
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
		// oxlint-disable-next-line no-await-in-loop -- each step depends on the folder the previous one reached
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

		if (hops > LINUX_MAXSYMLINKS) {
			throw new ChildWorktreeError(
				"include-link-escapes",
				`the link ${path} copied for ${INCLUDE_LIST_FILE} cannot be resolved: it passes more than ${LINUX_MAXSYMLINKS} links (a link loop)`,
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

async function canonicalLocation(location: string) {
	const folder = dirname(location);

	return folder === location ? location : join(await realpathOfNearestExisting(folder), basename(location));
}

async function protectedRootSpellings(protectedRoots: readonly string[]) {
	const spellings = new Set<string>();

	for (const root of protectedRoots) {
		if (!isAbsolute(root)) continue;
		spellings.add(root);
		// oxlint-disable-next-line no-await-in-loop -- a handful of roots, and a deterministic order
		spellings.add(await realpathOfNearestExisting(root));
	}

	return [...spellings];
}

async function rejectEscapingLinks(options: IncludeCopyOptions, links: readonly string[]) {
	const ownWorktree = await realpath(options.worktreePath);
	const roots = await protectedRootSpellings(options.protectedRoots);
	const escapes: string[] = [];

	for (const relativePath of links) {
		const linkPath = join(options.worktreePath, relativePath);
		// oxlint-disable-next-line no-await-in-loop -- the error lists escaping links in copy order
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

function untrackedPaths(statusOutput: string) {
	const records = splitNul(statusOutput);
	const untracked: string[] = [];

	for (let index = 0; index < records.length; index += 1) {
		const record = records[index];

		if (record.startsWith("?? ")) untracked.push(record.slice(3));

		if (record[0] === "R" || record[0] === "C") index += 1;
	}

	return untracked;
}

async function rejectUntrackedCopies(worktreePath: string) {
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

export async function copyWorktreeIncludes(options: IncludeCopyOptions) {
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
