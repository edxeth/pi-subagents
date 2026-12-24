import { existsSync } from "node:fs";
import { sessionSidecarPath } from "../../session/session-sidecars.ts";

export function getVerifierAttemptSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "vf-attempt");
}

export function isVerifierAttemptSession(sessionFile: string) {
	return existsSync(getVerifierAttemptSidecarPath(sessionFile));
}
