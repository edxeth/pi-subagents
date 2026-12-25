import { readFileSync, rmSync } from "node:fs";
import { hasErrorCode } from "../../error-code.ts";
import { getSpawnedMarkerFile, getSpawnFailedMarkerFile } from "../../session/interactive-process.ts";
import { forgetLauncherLink } from "../../process/launcher-link.ts";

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
		if (hasErrorCode(error, "ENOENT")) return undefined;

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

export interface PaneStart {
	doneSentinelFile: string;
	child: string;
	owner: string;
	ifUnconfirmed: string;
}

// WARNING: throws only when the launcher itself says that the child did not start; an unconfirmed child may run.
export async function confirmPaneStartedChild(
	{ doneSentinelFile, child, owner, ifUnconfirmed }: PaneStart,
	timeoutMs = SPAWN_ACKNOWLEDGEMENT_TIMEOUT_MS,
	files = SYSTEM_LAUNCH_FILES,
) {
	const acknowledgement: SpawnAcknowledgement = await pollAcknowledgement(
		doneSentinelFile,
		Date.now() + timeoutMs,
		timeoutMs,
		files,
	);

	if (acknowledgement.outcome === "unconfirmed") {
		console.warn(
			`[pi-subagents] could not confirm that the pane started the ${child} of ${owner} (${acknowledgement.reason}); ${ifUnconfirmed}`,
		);

		return;
	}

	if (acknowledgement.cleanupWarning) {
		console.warn(`[pi-subagents] spawn acknowledgement of ${owner}: ${acknowledgement.cleanupWarning}`);
	}

	if (acknowledgement.outcome === "failed") {
		forgetLauncherLink(doneSentinelFile);
		throw new Error(`The pane could not start the ${child} of ${owner}: ${acknowledgement.error}`);
	}
}
