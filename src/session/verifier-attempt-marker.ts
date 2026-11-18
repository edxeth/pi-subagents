import { existsSync } from "node:fs";

export function getVerifierAttemptSidecarPath(sessionFile: string) {
	return `${sessionFile}.vf-attempt`;
}

export function isVerifierAttemptSession(sessionFile: string) {
	return existsSync(getVerifierAttemptSidecarPath(sessionFile));
}
