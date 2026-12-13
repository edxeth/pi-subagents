import { lstat, mkdir, readdir, rename, rmdir, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isKeepEntryName } from "./keep-marker.ts";
import { CLAIM_DIR, OWNER_FILE, removeOwnedFolder } from "./record.ts";
import {
	assertAbsolute,
	type ClaimFolderContents,
	inspectClaimFolder,
	isOwnedClaimFolder,
	isOwnedRecordsFile,
	KEEP_DIR,
	MISSING_ENTRY_SCHEMA,
	newNonce,
} from "./record-files.ts";
import { leftoverTakeover, TAKEOVER_DIR, TAKER_FILE } from "./takeover-marker.ts";

const REMOVED_RECORDS_NAMESPACE = "pi-subagents-removed";

const UNFINISHED_DELETE_SCHEMA = Type.Object({ code: Type.Union([Type.Literal("ENOENT"), Type.Literal("ENOTEMPTY")]) });

async function inspectClaimFolderInTransit(path: string) {
	try {
		return await inspectClaimFolder(path, OWNER_FILE);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return { owned: [], foreign: [] } satisfies ClaimFolderContents;

		throw error;
	}
}

async function foreignKeepEntries(keep: string) {
	if (!(await isRealFolder(keep))) return ["."];

	return (await readdir(keep)).filter((name) => !isKeepEntryName(name));
}

async function removeKeepFolder(keep: string) {
	const foreign = await foreignKeepEntries(keep);

	if (foreign.length > 0) return foreign.map((name) => join(KEEP_DIR, name));

	for (const name of await readdir(keep)) {
		// oxlint-disable-next-line no-await-in-loop -- one entry at a time keeps the first failure deterministic
		await unlink(join(keep, name));
	}

	await rmdir(keep);

	return [];
}

async function listForeignEntries(folder: string, entries: readonly string[]) {
	const foreign: string[] = [];

	for (const name of entries) {
		if (name === KEEP_DIR) {
			// oxlint-disable-next-line no-await-in-loop -- the list keeps the order of the entries
			foreign.push(...(await foreignKeepEntries(join(folder, name))).map((inner) => join(name, inner)));
		} else if (name === CLAIM_DIR || isOwnedClaimFolder(name)) {
			// oxlint-disable-next-line no-await-in-loop -- the list keeps the order of the entries
			const contents = await inspectClaimFolderInTransit(join(folder, name));

			foreign.push(...contents.foreign.map((inner) => join(name, inner)));
		} else if (!isOwnedRecordsFile(name)) {
			foreign.push(name);
		}
	}

	return foreign;
}

export async function holdsOnlyClaim(folder: string) {
	return (await readdir(folder)).every((name) => name === CLAIM_DIR || isOwnedClaimFolder(name));
}

function removedRecordsRoot(commonDir: string) {
	return join(commonDir, REMOVED_RECORDS_NAMESPACE);
}

async function isRealFolder(path: string) {
	return (await lstat(path)).isDirectory();
}

async function deleteMovedRecords(moved: string) {
	// WARNING: never read through a link: unlinking record.json in a linked folder would delete another folder's file.
	if (!(await isRealFolder(moved))) return `${moved} is not a real folder (a symlink or another kind of entry)`;

	const foreign: string[] = [];

	for (const name of await readdir(moved)) {
		const path = join(moved, name);

		// oxlint-disable-next-line no-await-in-loop -- one entry at a time keeps the first failure deterministic
		if (isOwnedRecordsFile(name) && (await lstat(path)).isFile()) await unlink(path);
		// oxlint-disable-next-line no-await-in-loop
		else if (name === CLAIM_DIR || isOwnedClaimFolder(name)) await removeOwnedFolder(path);
		// oxlint-disable-next-line no-await-in-loop
		else if (name === TAKEOVER_DIR) await removeOwnedFolder(path, TAKER_FILE);
		// oxlint-disable-next-line no-await-in-loop
		else if (name === KEEP_DIR) foreign.push(...(await removeKeepFolder(path)));
		else foreign.push(name);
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

	if (entries.includes(TAKEOVER_DIR)) throw leftoverTakeover(join(folder, TAKEOVER_DIR));

	const foreign = await listForeignEntries(folder, entries);

	if (foreign.length > 0) {
		throw new Error(
			`refusing to remove the records folder ${folder}: it holds ${JSON.stringify(foreign)}, which pi-subagents did not write`,
		);
	}

	const root = removedRecordsRoot(dirname(dirname(folder)));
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
