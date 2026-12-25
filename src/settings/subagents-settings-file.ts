import { randomUUID } from "node:crypto";
import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { hasErrorCode } from "../error-code.ts";
import { isJsonObject, type JsonObject, parseJson } from "../session/session-json.ts";

// WARNING: docs/reference/settings.md documents this file in Pi's agent dir and its keys; writeSubagentsSettings keeps every key a change does not name.
const SETTINGS_FILE_NAME = "pi-subagents.json";

const NEW_FILE_MODE = 0o600;

type SettingsRead =
	| { ok: true; path: string; target: string; mode: number | undefined; exists: boolean; data: JsonObject }
	| { ok: false; path: string; error: string };

export type SettingsSnapshot = Extract<SettingsRead, { ok: true }>;

type SettingsWrite = { ok: true; path: string } | { ok: false; path: string; error: string };

function formatError(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

// WARNING: a settings file that is a symlink (a dotfiles setup) is read and written through to its target, so the link survives; a link whose target is gone fails the read (realpath throws), so no writer replaces it.
function resolveTarget(path: string) {
	let isLink: boolean;

	try {
		isLink = lstatSync(path).isSymbolicLink();
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return path;

		throw error;
	}

	return isLink ? realpathSync(path) : path;
}

export function readSubagentsSettings(agentDir: string) {
	const path = join(agentDir, SETTINGS_FILE_NAME);

	try {
		const target = resolveTarget(path);

		if (!existsSync(target)) {
			const empty: JsonObject = {};

			return { ok: true, path, target, mode: undefined, exists: false, data: empty } satisfies SettingsRead;
		}

		const mode = statSync(target).mode & 0o777;
		const parsed = parseJson(readFileSync(target, "utf8"));

		if (!isJsonObject(parsed)) throw new Error("expected a JSON object");

		return { ok: true, path, target, mode, exists: true, data: parsed } satisfies SettingsRead;
	} catch (error) {
		return { ok: false, path, error: `Could not read ${path}: ${formatError(error)}` } satisfies SettingsRead;
	}
}

// WARNING: replaces the whole file through a temp file and a rename, so a reader never sees half a file; it holds what the snapshot read plus the changed keys. It writes the file the snapshot was read from (a symlink's target as resolved then, so a link pointed elsewhere since never gets this data), keeps that file's permission bits (a new file gets 0600), and refuses a file the operator cannot write.
export function writeSubagentsSettings(read: SettingsSnapshot, changes: JsonObject) {
	const { path, target } = read;
	const mode = read.mode ?? NEW_FILE_MODE;
	let temporaryPath = "";

	try {
		if (read.exists) accessSync(target, constants.W_OK);
		else mkdirSync(dirname(target), { recursive: true });

		temporaryPath = join(dirname(target), `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
		writeFileSync(temporaryPath, `${JSON.stringify({ ...read.data, ...changes }, null, 2)}\n`, {
			encoding: "utf8",
			mode,
			flag: "wx",
		});
		chmodSync(temporaryPath, mode);
		renameSync(temporaryPath, target);

		return { ok: true, path } satisfies SettingsWrite;
	} catch (error) {
		const message = `Could not write ${path}: ${formatError(error)}`;

		try {
			if (temporaryPath) unlinkSync(temporaryPath);
		} catch {}

		return { ok: false, path, error: message } satisfies SettingsWrite;
	}
}
