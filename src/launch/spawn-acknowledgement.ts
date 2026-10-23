import { readFileSync, rmSync } from "node:fs";
import { getSpawnedMarkerFile, getSpawnFailedMarkerFile } from "../session/interactive-process.ts";

/**
 * Whether the pane launcher (`run-child.mjs`) started a child. Delivering the
 * command to a pane proves nothing: the pane's shell may fail to start the
 * child. A launch that asked for acknowledgement (`acknowledgeSpawn`) reads the
 * launcher's marker files next to the done sentinel. A generic non-zero done
 * sentinel is never read as "did not start": a child that started can exit
 * non-zero after it changed files.
 *
 * Only a readable spawn-failed marker proves that the child never ran, so only
 * `failed` may lead the caller to remove what the launch created. A marker
 * that cannot be read or removed is a transport problem, never a failed start.
 */
export type SpawnAcknowledgement =
	/** The child started. `cleanupWarning` names a marker that could not be removed. */
	| { outcome: "spawned"; cleanupWarning?: string }
	/** The child never started; `error` is the launcher's reason. */
	| { outcome: "failed"; error: string; cleanupWarning?: string }
	/** No marker could be read in time, or a marker could not be read: the child may run. */
	| { outcome: "unconfirmed"; reason: string };

/** The wait budget: the same 5 s the launch gives a child to create its session file (`waitForSessionFile`). */
export const SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS = 5000;

const SPAWN_ACKNOWLEDGEMENT_POLL_MS = 50;

/** A marker's text, undefined while it does not exist; the launcher writes each whole (rename), so an existing file is complete. */
function readMarker(path: string): string | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

/** The marker the launcher wrote, if any; a failure to read one is `unconfirmed`, never `failed`. */
function readAcknowledgement(doneSentinelFile: string): SpawnAcknowledgement | undefined {
	try {
		const failed = readMarker(getSpawnFailedMarkerFile(doneSentinelFile));

		if (failed !== undefined) return { outcome: "failed", error: failed.trim() };

		if (readMarker(getSpawnedMarkerFile(doneSentinelFile)) !== undefined) return { outcome: "spawned" };

		return undefined;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);

		return { outcome: "unconfirmed", reason: `cannot read the acknowledgement: ${message}` };
	}
}

/** Remove both markers; the outcome stands whether or not that works. */
function consumeMarkers(doneSentinelFile: string): string | undefined {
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

async function pollAcknowledgement(
	doneSentinelFile: string,
	deadline: number,
	timeoutMs: number,
): Promise<SpawnAcknowledgement> {
	const acknowledgement = readAcknowledgement(doneSentinelFile);

	if (acknowledgement?.outcome === "unconfirmed") return acknowledgement;

	if (acknowledgement) {
		const cleanupWarning = consumeMarkers(doneSentinelFile);

		return cleanupWarning === undefined ? acknowledgement : { ...acknowledgement, cleanupWarning };
	}

	if (Date.now() >= deadline) return { outcome: "unconfirmed", reason: `no acknowledgement within ${timeoutMs} ms` };
	await new Promise<void>((resolve) => setTimeout(resolve, SPAWN_ACKNOWLEDGEMENT_POLL_MS));

	return pollAcknowledgement(doneSentinelFile, deadline, timeoutMs);
}

/**
 * Wait up to `timeoutMs` for the launcher's acknowledgement, then consume its
 * marker. Never rejects: a file-system failure becomes `unconfirmed` or a
 * `cleanupWarning`.
 */
export function awaitSpawnAcknowledgement(doneSentinelFile: string, timeoutMs: number): Promise<SpawnAcknowledgement> {
	return pollAcknowledgement(doneSentinelFile, Date.now() + timeoutMs, timeoutMs);
}
