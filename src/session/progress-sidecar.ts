import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { sessionSidecarPath } from "./session-sidecars.ts";

function getSubagentProgressSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "progress");
}

export function writeSubagentProgressSidecar(sessionFile: string, stamp: string) {
	writeFileSync(getSubagentProgressSidecarPath(sessionFile), stamp, "utf8");
}

export function readSubagentProgressSidecar(sessionFile: string) {
	try {
		return readFileSync(getSubagentProgressSidecarPath(sessionFile), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

export function clearSubagentProgressSidecar(sessionFile: string) {
	rmSync(getSubagentProgressSidecarPath(sessionFile), { force: true });
}
