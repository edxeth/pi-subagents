import { randomBytes } from "node:crypto";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type Static, type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

/**
 * File primitives of the records folder: nonce names, atomic replacement,
 * and fail-closed JSON decoding. `record.ts` owns what the files mean; this
 * module owns how they are written and read. No Pi imports: the detached
 * verifier supervisor loads it.
 */

/** When a person may delete a records-folder entry that pi-subagents refuses to remove: the end of every such message. */
export const MANUAL_REMEDY = "only when no Pi session uses this repository";

/** Temporary files and claim folders are named `<final name>.<nonce>.tmp` until their rename. */
export const TEMPORARY_SUFFIX = ".tmp";

const NONCE_BYTES = 16;

/** A nonce as `newNonce` writes it: 16 random bytes as 32 lowercase hex digits. Nonces become path segments, so nothing else is accepted. */
export const NONCE_SOURCE = "[0-9a-f]{32}";

/** `<file>.<nonce>.tmp`, the temporary name `replaceFile` gives `file`. */
function temporaryNamePattern(file: string): RegExp {
	return new RegExp(`^${file.replaceAll(".", "\\.")}\\.${NONCE_SOURCE}\\.tmp$`);
}

export const MISSING_ENTRY_SCHEMA = Type.Object({ code: Type.Literal("ENOENT") });

/** What `mkdir` and `rename` report when the target already exists (`ENOTEMPTY` or `EEXIST` for a folder, by platform). */
export const EXISTING_ENTRY_SCHEMA = Type.Object({
	code: Type.Union([Type.Literal("EEXIST"), Type.Literal("ENOTEMPTY")]),
});

export function newNonce(): string {
	return randomBytes(NONCE_BYTES).toString("hex");
}

export function assertAbsolute(path: string, what: string): void {
	if (!isAbsolute(path)) throw new Error(`${what} must be an absolute path, got "${path}"`);
}

/** Write `content` to a temporary file next to `path`, flush it, and rename it over `path`. */
export async function replaceFile(path: string, content: string): Promise<void> {
	const temporary = `${path}.${newNonce()}${TEMPORARY_SUFFIX}`;
	const handle = await open(temporary, "wx");

	try {
		try {
			await handle.writeFile(content, "utf8");
			await handle.sync();
		} finally {
			await handle.close();
		}

		await rename(temporary, path);
	} catch (error) {
		await unlink(temporary);
		throw error;
	}
}

/** The first complaint of `Value.Errors`, for an error message. */
export function describeSchemaError(first: { instancePath: string; message: string } | undefined): string {
	return first ? `${first.instancePath || "the value"} ${first.message}` : "it does not match the expected format";
}

/** Parse and check one JSON file's text; `fail` gets the reason when it is not valid. */
export function decodeJson<S extends TSchema>(text: string, schema: S, fail: (reason: string) => Error): Static<S> {
	let parsed: unknown;

	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw fail(`it is not valid JSON (${String(error)})`);
	}

	if (!Value.Check(schema, parsed)) throw fail(describeSchemaError(Value.Errors(schema, parsed)[0]));

	return parsed;
}

export async function pathExists(path: string): Promise<boolean> {
	try {
		await lstat(path);

		return true;
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return false;

		throw error;
	}
}

/** Whether `name` inside a claim-like folder is `file` or a temporary copy of it that an interrupted write left. */
function isOwnedInnerFile(name: string, file: string): boolean {
	return name === file || temporaryNamePattern(file).test(name);
}

export const RECORD_FILE = "record.json";

export const CHILD_FILE = "child.json";

/** Files the records module writes in the records folder, and their temporary copies, removed with the folder. */
export function isOwnedRecordsFile(name: string): boolean {
	return [RECORD_FILE, CHILD_FILE].some((file) => isOwnedInnerFile(name, file));
}

const OWNED_CLAIM_FOLDER_PATTERN = new RegExp(
	`^(?:claim\\.${NONCE_SOURCE}\\.tmp|stale\\.${NONCE_SOURCE}|released\\.${NONCE_SOURCE})$`,
);

/** Claim folders moved aside or left half made by a crash: `claim.<nonce>.tmp`, `stale.<nonce>`, `released.<nonce>`. */
export function isOwnedClaimFolder(name: string): boolean {
	return OWNED_CLAIM_FOLDER_PATTERN.test(name);
}

/** What a folder this module calls claim-like holds: its own files, and every other entry as foreign. */
export interface ClaimFolderContents {
	owned: string[];
	/** Names inside the folder; "." when the entry itself is not a real folder. */
	foreign: string[];
}

/**
 * Look at a claim-like folder without following links (`lstat`): the entry
 * must be a real folder, and only `file` and its temporary copies, each a
 * regular file, are its own. A symlink, here or inside, is foreign, so
 * nothing outside the records folder is ever read through or deleted.
 */
export async function inspectClaimFolder(path: string, file: string): Promise<ClaimFolderContents> {
	if (!(await lstat(path)).isDirectory()) return { owned: [], foreign: ["."] };

	const contents: ClaimFolderContents = { owned: [], foreign: [] };

	for (const name of await readdir(path)) {
		// Sequential on purpose: the lists keep the order of the entries.
		// oxlint-disable-next-line no-await-in-loop
		const ownFile = isOwnedInnerFile(name, file) && (await lstat(join(path, name))).isFile();

		(ownFile ? contents.owned : contents.foreign).push(name);
	}

	return contents;
}
