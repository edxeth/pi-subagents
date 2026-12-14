import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { isJsonObject, type JsonObject, parseJson } from "../session/session-json.ts";

// WARNING: README (pi-subagents.json) documents this file in Pi's agent dir and its keys; every writer keeps the keys it does not own.
const SETTINGS_FILE_NAME = "pi-subagents.json";

type SettingsRead =
	| { ok: true; path: string; exists: boolean; data: JsonObject }
	| { ok: false; path: string; error: string };

type SettingsWrite = { ok: true; path: string } | { ok: false; path: string; error: string };

function formatError(cause: unknown) {
	return cause instanceof Error ? cause.message : String(cause);
}

export function readSubagentsSettings(agentDir: string) {
	const path = join(agentDir, SETTINGS_FILE_NAME);

	try {
		if (!existsSync(path)) {
			const empty: JsonObject = {};

			return { ok: true, path, exists: false, data: empty } satisfies SettingsRead;
		}

		const parsed = parseJson(readFileSync(path, "utf8"));

		if (!isJsonObject(parsed)) throw new Error("expected a JSON object");

		return { ok: true, path, exists: true, data: parsed } satisfies SettingsRead;
	} catch (error) {
		return { ok: false, path, error: `Could not read ${path}: ${formatError(error)}` } satisfies SettingsRead;
	}
}

// WARNING: replaces the whole file through a temp file and a rename, so a reader never sees half a file; the caller decides which keys it holds.
export function writeSubagentsSettings(agentDir: string, data: JsonObject) {
	const path = join(agentDir, SETTINGS_FILE_NAME);
	const temporaryPath = join(agentDir, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);

	try {
		mkdirSync(agentDir, { recursive: true });
		writeFileSync(temporaryPath, `${JSON.stringify(data, null, 2)}\n`, {
			encoding: "utf8",
			mode: 0o600,
			flag: "wx",
		});
		chmodSync(temporaryPath, 0o600);
		renameSync(temporaryPath, path);

		return { ok: true, path } satisfies SettingsWrite;
	} catch (error) {
		const message = `Could not write ${path}: ${formatError(error)}`;

		try {
			unlinkSync(temporaryPath);
		} catch {}

		return { ok: false, path, error: message } satisfies SettingsWrite;
	}
}

// WARNING: never overwrites a file it cannot read as a JSON object: that would drop the keys the user wrote there.
export function mergeSubagentsSettings(agentDir: string, patch: JsonObject) {
	const read = readSubagentsSettings(agentDir);

	if (!read.ok) return { ok: false, path: read.path, error: read.error } satisfies SettingsWrite;

	return writeSubagentsSettings(agentDir, { ...read.data, ...patch });
}
