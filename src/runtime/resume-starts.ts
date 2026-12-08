import { realpathSync } from "node:fs";
import { resolve } from "node:path";

declare global {
	var piSubagentsResumeStartsV1: Set<string> | undefined;
}

const startingResumes = (globalThis.piSubagentsResumeStartsV1 ??= new Set());

const UNRESOLVABLE_PATH_CODES = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

export function sessionFileIdentity(path: string) {
	try {
		return realpathSync(path);
	} catch (error) {
		if (error instanceof Error && "code" in error && UNRESOLVABLE_PATH_CODES.has(String(error.code))) {
			return resolve(path);
		}

		throw error;
	}
}

export function claimResumeStart(sessionFile: string) {
	const key = sessionFileIdentity(sessionFile);

	if (startingResumes.has(key)) {
		throw new Error(
			`Session ${sessionFile} is already being resumed by another call, and its child is still starting. ` +
				"Wait for that resume to finish; a second child is not started.",
		);
	}

	startingResumes.add(key);

	return () => {
		startingResumes.delete(key);
	};
}
