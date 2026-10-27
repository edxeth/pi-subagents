import { existsSync } from "node:fs";

/**
 * Where the `llm-as-a-verifier` attempt marker lives: `<session file>.vf-attempt`.
 * The typebox-checked reader and writer are in `verifier-attempt-sidecar.ts`;
 * this leaf stays typebox-free so the child extension graph can ask whether its
 * own session is an attempt.
 */
export function getVerifierAttemptSidecarPath(sessionFile: string): string {
	return `${sessionFile}.vf-attempt`;
}

/** True when the fan-out launch marked this session as a verifier attempt (it writes the marker before the attempt starts). */
export function isVerifierAttemptSession(sessionFile: string): boolean {
	return existsSync(getVerifierAttemptSidecarPath(sessionFile));
}
