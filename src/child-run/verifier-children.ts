import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import type { RunningSubagent } from "../types.ts";
import { isVerifiedRun } from "./outstanding-work.ts";

export function isVerifierRun(child: RunningSubagent) {
	return (
		isVerifiedRun(child) ||
		child.launchMetadata?.verifierRun !== undefined ||
		isVerifierAttemptSession(child.sessionFile)
	);
}
