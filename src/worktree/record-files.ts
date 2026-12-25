import { randomBytes } from "node:crypto";
import { lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";

export const MANUAL_REMEDY = "only when no Pi session uses this repository";

const NONCE_BYTES = 16;

export const NONCE_SOURCE = "[0-9a-f]{32}";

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

export function temporaryName(name: string) {
	return `${name}.${newNonce()}.tmp`;
}

const TEMPORARY_ENDING = new RegExp(`\\.${NONCE_SOURCE}\\.tmp$`);

export function finishedName(name: string) {
	return name.replace(TEMPORARY_ENDING, "");
}

export async function replaceFile(path: string, content: string) {
	const temporary = temporaryName(path);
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

export async function lstatIfPresent(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (Value.Check(MISSING_ENTRY_SCHEMA, error)) return undefined;

		throw error;
	}
}

export async function pathExists(path: string) {
	return (await lstatIfPresent(path)) !== undefined;
}

const RECORDS_NAMESPACE = "pi-subagents";

const REMOVED_RECORDS_NAMESPACE = "pi-subagents-removed";

const CHILD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function recordsNamespace(commonDir: string) {
	assertAbsolute(commonDir, "the Git common dir");

	return join(commonDir, RECORDS_NAMESPACE);
}

export function recordsFolder(commonDir: string, childId: string) {
	const namespace = recordsNamespace(commonDir);

	if (!CHILD_ID_PATTERN.test(childId)) {
		throw new Error(`a child id must be one plain path segment of letters, digits, ".", "_", or "-", got "${childId}"`);
	}

	return join(namespace, childId);
}

export function commonDirOfRecords(folder: string) {
	return dirname(dirname(folder));
}

export function removedRecordsRoot(commonDir: string) {
	return join(commonDir, REMOVED_RECORDS_NAMESPACE);
}

export const RECORD_FILE = "record.json";

export const CHILD_FILE = "child.json";

export const KEEP_DIR = "keep";

export const CLAIM_DIR = "claim";

export const TAKEOVER_DIR = "takeover";

const STALE_PREFIX = "stale";

const RELEASED_PREFIX = "released";

export function staleClaimName(nonce: string) {
	return `${STALE_PREFIX}.${nonce}`;
}

export function releasedClaimName(nonce: string) {
	return `${RELEASED_PREFIX}.${nonce}`;
}

const MOVED_CLAIM_PATTERN = new RegExp(`^(?:${STALE_PREFIX}|${RELEASED_PREFIX})\\.${NONCE_SOURCE}$`);

type RecordsEntryKind = "record-file" | "claim" | "takeover" | "keep" | "foreign";

export function recordsEntryKind(name: string) {
	const finished = finishedName(name);

	if (finished === RECORD_FILE || finished === CHILD_FILE) return "record-file" satisfies RecordsEntryKind;

	if (finished === CLAIM_DIR || MOVED_CLAIM_PATTERN.test(name)) return "claim" satisfies RecordsEntryKind;

	if (name === TAKEOVER_DIR) return "takeover" satisfies RecordsEntryKind;

	return (name === KEEP_DIR ? "keep" : "foreign") satisfies RecordsEntryKind;
}
