import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isJsonObject, type JsonObject, parseJson } from "./session-json.ts";
import { sessionSidecarPath } from "./session-sidecars.ts";

export function getSubagentExitSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "exit");
}

export function hasSubagentExitSidecar(sessionFile: string) {
	return existsSync(getSubagentExitSidecarPath(sessionFile));
}

export function clearSubagentExitSidecar(sessionFile: string) {
	rmSync(getSubagentExitSidecarPath(sessionFile), { force: true });
}

export function writeSubagentExitSidecar(sessionFile: string, payload: JsonObject, opts?: { supersede?: boolean }) {
	const exitFile = getSubagentExitSidecarPath(sessionFile);

	if (existsSync(exitFile)) {
		if (!opts?.supersede) return false;

		try {
			const existing = parseJson(readFileSync(exitFile, "utf8"));

			if (existing !== null && (!isJsonObject(existing) || existing.type !== "error")) return false;
		} catch {}
	}

	writeFileSync(exitFile, JSON.stringify(payload), "utf8");

	return true;
}
