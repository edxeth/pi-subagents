import { readFileSync, rmSync } from "node:fs";
import { getSpawnedMarkerFile, getSpawnFailedMarkerFile } from "../../session/interactive-process.ts";

type SpawnAcknowledgement =
	| { outcome: "spawned"; cleanupWarning?: string }
	| { outcome: "failed"; error: string; cleanupWarning?: string }
	| { outcome: "unconfirmed"; reason: string };

export interface LaunchFiles {
	read(path: string): string;
	remove(path: string): void;
}

export const SYSTEM_LAUNCH_FILES: LaunchFiles = {
	read: (path) => readFileSync(path, "utf8"),
	remove: (path) => rmSync(path, { force: true }),
};

export const SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS = 5000;

const SPAWN_ACKNOWLEDGEMENT_POLL_MS = 50;

function readMarker(path: string, files: LaunchFiles) {
	try {
		return files.read(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

function readAcknowledgement(doneSentinelFile: string, files: LaunchFiles) {
	try {
		const failed = readMarker(getSpawnFailedMarkerFile(doneSentinelFile), files);

		if (failed !== undefined) return { outcome: "failed", error: failed.trim() } satisfies SpawnAcknowledgement;

		if (readMarker(getSpawnedMarkerFile(doneSentinelFile), files) !== undefined)
			return { outcome: "spawned" } satisfies SpawnAcknowledgement;

		return undefined;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);

		return {
			outcome: "unconfirmed",
			reason: `cannot read the acknowledgement: ${message}`,
		} satisfies SpawnAcknowledgement;
	}
}

function consumeMarkers(doneSentinelFile: string, files: LaunchFiles) {
	const problems: string[] = [];

	for (const marker of [getSpawnedMarkerFile(doneSentinelFile), getSpawnFailedMarkerFile(doneSentinelFile)]) {
		try {
			files.remove(marker);
		} catch (error) {
			problems.push(`cannot remove ${marker}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	return problems.length > 0 ? problems.join("; ") : undefined;
}

async function pollAcknowledgement(doneSentinelFile: string, deadline: number, timeoutMs: number, files: LaunchFiles) {
	const acknowledgement = readAcknowledgement(doneSentinelFile, files);

	if (acknowledgement?.outcome === "unconfirmed") return acknowledgement;

	if (acknowledgement) {
		const cleanupWarning = consumeMarkers(doneSentinelFile, files);

		return (
			cleanupWarning === undefined ? acknowledgement : { ...acknowledgement, cleanupWarning }
		) satisfies SpawnAcknowledgement;
	}

	if (Date.now() >= deadline)
		return {
			outcome: "unconfirmed",
			reason: `no acknowledgement within ${timeoutMs} ms`,
		} satisfies SpawnAcknowledgement;
	await new Promise<void>((resolve) => setTimeout(resolve, SPAWN_ACKNOWLEDGEMENT_POLL_MS));

	return pollAcknowledgement(doneSentinelFile, deadline, timeoutMs, files);
}

export function awaitSpawnAcknowledgement(doneSentinelFile: string, timeoutMs: number, files = SYSTEM_LAUNCH_FILES) {
	const acknowledgement: Promise<SpawnAcknowledgement> = pollAcknowledgement(
		doneSentinelFile,
		Date.now() + timeoutMs,
		timeoutMs,
		files,
	);

	return acknowledgement;
}
