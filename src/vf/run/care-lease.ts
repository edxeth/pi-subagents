import { writeFileSync } from "node:fs";
import { isPidAlive } from "../../runtime/pid-liveness.ts";
import { CARE_LEASE_SCHEMA } from "./manifest-schema.ts";
import { readCheckedJsonFile, verifiedRunFilePaths } from "./types.ts";

/**
 * Serialize supervisor respawn: exactly one session may spawn a replacement
 * supervisor for an orphaned run. A lease held by a dead pid is stale and
 * may be taken over; the replacement supervisor releases the lease once it
 * owns the run.
 */
interface VerifiedRunCareLeaseOutcome {
	taken: boolean;
	holderPid?: number;
}

/** A recorded prior holder still running: it keeps the care lease. */
function isLiveCareLeaseHolder(pid: number | undefined): boolean {
	return pid !== undefined && pid > 0 && isPidAlive(pid);
}

export function takeVerifiedRunCareLease(runDir: string): VerifiedRunCareLeaseOutcome {
	const paths = verifiedRunFilePaths(runDir);
	const lease = { pid: process.pid, takenAt: new Date().toISOString() };

	if (createCareLease(paths, lease)) return { taken: true };

	return takeOverCareLease(paths, lease);
}

/** Exclusive-create the care lease; false means a holder file already exists. */
function createCareLease(
	paths: ReturnType<typeof verifiedRunFilePaths>,
	lease: { pid: number; takenAt: string },
): boolean {
	try {
		writeFileSync(paths.careLease, `${JSON.stringify(lease, null, "\t")}\n`, { flag: "wx" });

		return true;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	}

	return false;
}

/** Take over an existing care lease when its holder is dead; a live prior holder keeps it. */
function takeOverCareLease(
	paths: ReturnType<typeof verifiedRunFilePaths>,
	lease: { pid: number; takenAt: string },
): VerifiedRunCareLeaseOutcome {
	try {
		const prior = readCheckedJsonFile(paths.careLease, CARE_LEASE_SCHEMA);

		if (isLiveCareLeaseHolder(prior.pid)) {
			return { taken: false, holderPid: prior.pid };
		}
	} catch {
		// Unreadable lease: take over rather than block recovery.
	}

	writeFileSync(paths.careLease, `${JSON.stringify(lease, null, "\t")}\n`);

	// Plain overwrite is last-writer-wins: re-read to detect a concurrent
	// winner so exactly one contender proceeds to spawn.
	try {
		const winner = readCheckedJsonFile(paths.careLease, CARE_LEASE_SCHEMA);

		if (winner.pid !== process.pid) return { taken: false, holderPid: winner.pid };
	} catch {
		return { taken: false };
	}

	return { taken: true };
}
