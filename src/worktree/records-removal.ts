import { lstat, mkdir, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { inspectClaimFolder, leftoverTakeover, removeClaimFolder, removeTakeoverFolder } from "./claim.ts";
import { isKeepEntryName } from "./keep-marker.ts";
import {
	assertAbsolute,
	commonDirOfRecords,
	MISSING_ENTRY_SCHEMA,
	newNonce,
	recordsEntryKind,
	removedRecordsRoot,
	TAKEOVER_DIR,
} from "./record-files.ts";

const UNFINISHED_DELETE_SCHEMA = Type.Object({ code: Type.Union([Type.Literal("ENOENT"), Type.Literal("ENOTEMPTY")]) });

async function isRealFolder(path: string) {
	return (await lstat(path)).isDirectory();
}

async function foreignClaimEntries(claim: string) {
	try {
		return (await inspectClaimFolder(claim)).foreign;
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return [];

		throw error;
	}
}

async function foreignKeepEntries(keep: string) {
	if (!(await isRealFolder(keep))) return ["."];

	return (await readdir(keep)).filter((name) => !isKeepEntryName(name));
}

async function removeKeepFolder(keep: string) {
	const foreign = await foreignKeepEntries(keep);

	if (foreign.length > 0) return foreign;

	for (const name of await readdir(keep)) {
		// oxlint-disable-next-line no-await-in-loop -- one entry at a time keeps the first failure deterministic
		await unlink(join(keep, name));
	}

	await rmdir(keep);

	return [];
}

async function foreignPartsOf(folder: string, name: string) {
	const path = join(folder, name);
	const kind = recordsEntryKind(name);

	if (kind === "record-file") return [];

	if (kind === "claim") return (await foreignClaimEntries(path)).map((inner) => join(name, inner));

	if (kind === "keep") return (await foreignKeepEntries(path)).map((inner) => join(name, inner));

	return [name];
}

async function deleteMovedEntry(folder: string, name: string) {
	const path = join(folder, name);
	const kind = recordsEntryKind(name);

	if (kind === "foreign" || (kind === "record-file" && !(await lstat(path)).isFile())) return [name];

	if (kind === "keep") return (await removeKeepFolder(path)).map((inner) => join(name, inner));

	if (kind === "record-file") await unlink(path);
	else if (kind === "claim") await removeClaimFolder(path);
	else await removeTakeoverFolder(path);

	return [];
}

export async function holdsOnlyClaim(folder: string) {
	return (await readdir(folder)).every((name) => recordsEntryKind(name) === "claim");
}

async function deleteMovedRecords(moved: string) {
	// WARNING: never read through a link: unlinking record.json in a linked folder would delete another folder's file.
	if (!(await isRealFolder(moved))) return `${moved} is not a real folder (a symlink or another kind of entry)`;

	const foreign: string[] = [];

	for (const name of await readdir(moved)) {
		// oxlint-disable-next-line no-await-in-loop -- one entry at a time keeps the first failure deterministic
		foreign.push(...(await deleteMovedEntry(moved, name)));
	}

	if (foreign.length > 0) return `it holds ${JSON.stringify(foreign)}, which pi-subagents did not write`;

	await rmdir(moved);

	return undefined;
}

export interface UnfinishedRemoval {
	path: string;
	reason: string;
}

export async function deleteRemovedRecords(commonDir: string) {
	const root = removedRecordsRoot(commonDir);
	const unfinished: UnfinishedRemoval[] = [];
	let names: string[];

	try {
		if (!(await isRealFolder(root))) {
			return [{ path: root, reason: "it is not a real folder (a symlink or another kind of entry)" }];
		}

		names = await readdir(root);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return unfinished;

		throw error;
	}

	// WARNING: the root itself stays: a removal in another session may be between its mkdir of the root and its rename into it.
	for (const name of names) {
		const moved = join(root, name);

		try {
			// oxlint-disable-next-line no-await-in-loop -- one folder at a time keeps the first failure deterministic
			const reason = await deleteMovedRecords(moved);

			if (reason !== undefined) unfinished.push({ path: moved, reason });
		} catch (error) {
			if (!Value.Check(UNFINISHED_DELETE_SCHEMA, error)) {
				unfinished.push({ path: moved, reason: error instanceof Error ? error.message : String(error) });
			}
		}
	}

	return unfinished;
}

export async function removeRecordsFolder(folder: string) {
	assertAbsolute(folder, "the records folder");

	const entries = await readdir(folder);

	if (entries.includes(TAKEOVER_DIR)) throw leftoverTakeover(folder);

	const foreign: string[] = [];

	for (const name of entries) {
		// oxlint-disable-next-line no-await-in-loop -- the list keeps the order of the entries
		foreign.push(...(await foreignPartsOf(folder, name)));
	}

	if (foreign.length > 0) {
		throw new Error(
			`refusing to remove the records folder ${folder}: it holds ${JSON.stringify(foreign)}, which pi-subagents did not write`,
		);
	}

	const root = removedRecordsRoot(commonDirOfRecords(folder));
	const moved = join(root, `${basename(folder)}.${newNonce()}`);

	await mkdir(root, { recursive: true });

	if (!(await isRealFolder(root))) {
		throw new Error(
			`refusing to move the records folder ${folder} into ${root}: it is not a real folder (a symlink or another kind of entry)`,
		);
	}

	// WARNING: one rename takes the whole folder away, so a racing claim attempt fails inside the moved folder and never sees a half-deleted one.
	await rename(folder, moved);

	try {
		await deleteMovedRecords(moved);
	} catch {
		// WARNING: the rename above already removed the records; deleteRemovedRecords retries the moved copy and reports what it cannot delete.
	}
}
