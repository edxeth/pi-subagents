import { realpathSync } from "node:fs";

declare global {
	var piSubagentsResumeStartsV1: Set<string> | undefined;
}

const startingResumes = (globalThis.piSubagentsResumeStartsV1 ??= new Set());

export function claimResumeStart(sessionFile: string) {
	const key = realpathSync(sessionFile);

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
