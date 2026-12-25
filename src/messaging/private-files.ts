import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { temporaryFileName } from "../session/inbox-names.ts";
import type { JsonObject } from "../session/session-json.ts";

export const PRIVATE_FOLDER_MODE = 0o700;

export const PRIVATE_FILE_MODE = 0o600;

const TEMPORARY_FOLDER_RANDOM_BYTES = 8;

export function ensurePrivateFolder(path: string) {
	mkdirSync(path, { recursive: true, mode: PRIVATE_FOLDER_MODE });
}

// WARNING: another process reads these files at any moment: the rename shows it the whole file or none.
export function writeWholeJson(folder: string, name: string, value: JsonObject) {
	ensurePrivateFolder(folder);
	const temporary = join(folder, temporaryFileName(name));

	writeFileSync(temporary, `${JSON.stringify(value)}\n`, { mode: PRIVATE_FILE_MODE });
	renameSync(temporary, join(folder, name));
}

export function isMissingFile(error: unknown): error is NodeJS.ErrnoException {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

export function temporaryFolderPath(prefix: string) {
	return join(tmpdir(), `${prefix}${process.pid}-${randomBytes(TEMPORARY_FOLDER_RANDOM_BYTES).toString("hex")}`);
}
