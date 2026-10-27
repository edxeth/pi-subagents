import { isVerifierAttemptSession } from "../session/verifier-attempt-marker.ts";
import type { RunningSubagent } from "../types.ts";

/**
 * Whether a running child is part of an `llm-as-a-verifier` run: an attempt,
 * or the run that adopted the attempts. Such children take no messages and
 * are listed nowhere (ADR 0006, "Delivery by receiver state").
 */
export function isVerifierRun(child: RunningSubagent): boolean {
	return (
		child.verifiedRunDir !== undefined ||
		child.launchMetadata?.verifierRun !== undefined ||
		isVerifierAttemptSession(child.sessionFile)
	);
}
