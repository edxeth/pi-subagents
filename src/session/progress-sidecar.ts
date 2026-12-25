import { rmSync } from "node:fs";
import { readSidecar, replaceSidecar, sessionSidecarPath } from "./session-sidecars.ts";

function getSubagentProgressSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "progress");
}

export function encodeProgressStamp(completedOutputs: number, at: number) {
	return `${process.pid}:${completedOutputs}:${at}`;
}

export function progressStampTime(stamp: string) {
	const at = Number(/^\d+:\d+:(\d+)$/.exec(stamp.trim())?.[1] ?? Number.NaN);

	return Number.isSafeInteger(at) ? at : undefined;
}

export function writeSubagentProgressSidecar(sessionFile: string, stamp: string) {
	replaceSidecar(getSubagentProgressSidecarPath(sessionFile), stamp);
}

export function readSubagentProgressSidecar(sessionFile: string) {
	return readSidecar(getSubagentProgressSidecarPath(sessionFile));
}

export function clearSubagentProgressSidecar(sessionFile: string) {
	rmSync(getSubagentProgressSidecarPath(sessionFile), { force: true });
}
