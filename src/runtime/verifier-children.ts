import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import type { RunningSubagent } from "../types.ts";

export function isVerifierRun(child: RunningSubagent) {
	return (
		child.verifiedRunDir !== undefined ||
		child.launchMetadata?.verifierRun !== undefined ||
		isVerifierAttemptSession(child.sessionFile)
	);
}
