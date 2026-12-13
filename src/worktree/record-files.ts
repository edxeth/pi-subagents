import { randomBytes } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

export const MANUAL_REMEDY = "only when no Pi session uses this repository";

export const TEMPORARY_SUFFIX = ".tmp";

const NONCE_BYTES = 16;

export const NONCE_SOURCE = "[0-9a-f]{32}";

function temporaryNamePattern(file: string) {
	return new RegExp(`^${file.replaceAll(".", "\\.")}\\.${NONCE_SOURCE}\\.tmp$`);
}

export const MISSING_ENTRY_SCHEMA = Type.Object({ code: Type.Literal("ENOENT") });

export const EXISTING_ENTRY_SCHEMA = Type.Object({
	code: Type.Union([Type.Literal("EEXIST"), Type.Literal("ENOTEMPTY")]),
});

export function newNonce() {
	return randomBytes(NONCE_BYTES).toString("hex");
}

export function assertAbsolute(path: string, what: string) {
	if (!isAbsolute(path)) throw new Error(`${what} must be an absolute path, got "${path}"`);
}

export async function replaceFile(path: string, content: string) {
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

export function describeSchemaError(first: { instancePath: string; message: string } | undefined) {
	return first ? `${first.instancePath || "the value"} ${first.message}` : "it does not match the expected format";
}

export function decodeJson<S extends TSchema>(text: string, schema: S, fail: (reason: string) => Error) {
	let parsed: unknown;

	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw fail(`it is not valid JSON (${String(error)})`);
	}

	if (!Value.Check(schema, parsed)) throw fail(describeSchemaError(Value.Errors(schema, parsed)[0]));

	return parsed;
}

export async function pathExists(path: string) {
	try {
		await lstat(path);

		return true;
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return false;

		throw error;
	}
}

function isOwnedInnerFile(name: string, file: string) {
	return name === file || temporaryNamePattern(file).test(name);
}

export const RECORD_FILE = "record.json";

export const CHILD_FILE = "child.json";

export const KEEP_DIR = "keep";

export function isOwnedRecordsFile(name: string) {
	return [RECORD_FILE, CHILD_FILE].some((file) => isOwnedInnerFile(name, file));
}

const OWNED_CLAIM_FOLDER_PATTERN = new RegExp(
	`^(?:claim\\.${NONCE_SOURCE}\\.tmp|stale\\.${NONCE_SOURCE}|released\\.${NONCE_SOURCE})$`,
);

export function isOwnedClaimFolder(name: string) {
	return OWNED_CLAIM_FOLDER_PATTERN.test(name);
}

export interface ClaimFolderContents {
	owned: string[];
	foreign: string[];
}

export interface ClaimFolderReader {
	lstat(path: string): Promise<Stats>;
	readdir(path: string): Promise<string[]>;
}

const FILE_SYSTEM_READER: ClaimFolderReader = {
	lstat: (path) => lstat(path),
	readdir: (path) => readdir(path),
};

export async function inspectClaimFolder(path: string, file: string, reader = FILE_SYSTEM_READER) {
	if (!(await reader.lstat(path)).isDirectory()) return { owned: [], foreign: ["."] } satisfies ClaimFolderContents;

	const contents: ClaimFolderContents = { owned: [], foreign: [] };

	for (const name of await reader.readdir(path)) {
		// oxlint-disable-next-line no-await-in-loop -- the lists keep the order of the entries
		const ownFile = isOwnedInnerFile(name, file) && (await reader.lstat(join(path, name))).isFile();

		(ownFile ? contents.owned : contents.foreign).push(name);
	}

	return contents;
}
