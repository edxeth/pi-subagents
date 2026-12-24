import { writeFileSync } from "node:fs";
import { isPidAlive } from "../../process/pid-liveness.ts";
import { CARE_LEASE_SCHEMA } from "./manifest-schema.ts";
import { readCheckedJsonFile, verifiedRunFilePaths } from "./types.ts";

interface VerifiedRunCareLeaseOutcome {
	taken: boolean;
	holderPid?: number;
}

function isLiveCareLeaseHolder(pid: number | undefined) {
	return pid !== undefined && pid > 0 && isPidAlive(pid);
}

export function takeVerifiedRunCareLease(runDir: string) {
	const paths = verifiedRunFilePaths(runDir);
	const lease = { pid: process.pid, takenAt: new Date().toISOString() };

	if (createCareLease(paths, lease)) return { taken: true } satisfies VerifiedRunCareLeaseOutcome;

	return takeOverCareLease(paths, lease);
}

function createCareLease(paths: ReturnType<typeof verifiedRunFilePaths>, lease: { pid: number; takenAt: string }) {
	try {
		writeFileSync(paths.careLease, `${JSON.stringify(lease, null, "\t")}\n`, { flag: "wx" });

		return true;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
	}

	return false;
}

function takeOverCareLease(paths: ReturnType<typeof verifiedRunFilePaths>, lease: { pid: number; takenAt: string }) {
	try {
		const prior = readCheckedJsonFile(paths.careLease, CARE_LEASE_SCHEMA);

		if (isLiveCareLeaseHolder(prior.pid)) {
			return { taken: false, holderPid: prior.pid } satisfies VerifiedRunCareLeaseOutcome;
		}
	} catch {}

	writeFileSync(paths.careLease, `${JSON.stringify(lease, null, "\t")}\n`);

	try {
		const winner = readCheckedJsonFile(paths.careLease, CARE_LEASE_SCHEMA);

		if (winner.pid !== process.pid)
			return { taken: false, holderPid: winner.pid } satisfies VerifiedRunCareLeaseOutcome;
	} catch {
		return { taken: false } satisfies VerifiedRunCareLeaseOutcome;
	}

	return { taken: true } satisfies VerifiedRunCareLeaseOutcome;
}
