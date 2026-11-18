import { readFileSync, rmSync } from "node:fs";
import { getSpawnedMarkerFile, getSpawnFailedMarkerFile } from "../session/interactive-process.ts";

type SpawnAcknowledgement =
	| { outcome: "spawned"; cleanupWarning?: string }
	| { outcome: "failed"; error: string; cleanupWarning?: string }
	| { outcome: "unconfirmed"; reason: string };

export const SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS = 5000;

const SPAWN_ACKNOWLEDGEMENT_POLL_MS = 50;

function readMarker(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

function readAcknowledgement(doneSentinelFile: string) {
	try {
		const failed = readMarker(getSpawnFailedMarkerFile(doneSentinelFile));

		if (failed !== undefined) return { outcome: "failed", error: failed.trim() } satisfies SpawnAcknowledgement;

		if (readMarker(getSpawnedMarkerFile(doneSentinelFile)) !== undefined)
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

function consumeMarkers(doneSentinelFile: string) {
	const problems: string[] = [];

	for (const marker of [getSpawnedMarkerFile(doneSentinelFile), getSpawnFailedMarkerFile(doneSentinelFile)]) {
		try {
			rmSync(marker, { force: true });
		} catch (error) {
			problems.push(`cannot remove ${marker}: ${error instanceof Error ? error.message : String(error)}`);
		}
	}

	return problems.length > 0 ? problems.join("; ") : undefined;
}

async function pollAcknowledgement(doneSentinelFile: string, deadline: number, timeoutMs: number) {
	const acknowledgement = readAcknowledgement(doneSentinelFile);

	if (acknowledgement?.outcome === "unconfirmed") return acknowledgement;

	if (acknowledgement) {
		const cleanupWarning = consumeMarkers(doneSentinelFile);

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

	return pollAcknowledgement(doneSentinelFile, deadline, timeoutMs);
}

export function awaitSpawnAcknowledgement(doneSentinelFile: string, timeoutMs: number) {
	const acknowledgement: Promise<SpawnAcknowledgement> = pollAcknowledgement(
		doneSentinelFile,
		Date.now() + timeoutMs,
		timeoutMs,
	);

	return acknowledgement;
}
