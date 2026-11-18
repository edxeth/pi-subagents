import { resolve } from "node:path";
import { readSubagentLaunchMetadataEntries } from "../../session/launch-metadata-reader.ts";
import type { PersistedVerifierRunLaunchMetadata } from "../../session/session-files.ts";
import { readVerifierAttemptSidecar } from "../../session/verifier-attempt-sidecar.ts";
import { listVerifiedRuns } from "./client.ts";
import { verifiedRunsBaseDir } from "./launch.ts";
import { readVerifiedRunManifest } from "./types.ts";

function markedAttempt(sessionFile: string) {
	return readSubagentLaunchMetadataEntries(sessionFile).find((entry) => entry.verifierRun)?.verifierRun;
}

function sidecarAttempt(sessionFile: string) {
	try {
		return readVerifierAttemptSidecar(sessionFile) ?? undefined;
	} catch (error) {
		throw new Error(
			`Cannot resume session ${sessionFile}: ${error instanceof Error ? error.message : String(error)}; ` +
				"the session may be an llm-as-a-verifier attempt, which is not resumable. Nothing was changed.",
			{ cause: error },
		);
	}
}

function recordedAttempt(sessionFile: string, cwd: string) {
	const target = resolve(sessionFile);

	for (const runDir of listVerifiedRuns(verifiedRunsBaseDir(cwd))) {
		let manifest;

		try {
			manifest = readVerifiedRunManifest(runDir);
		} catch {
			continue;
		}

		const candidate = manifest.request.candidates.find((spec) => resolve(spec.sessionFile) === target);

		if (candidate)
			return { runId: manifest.runId, index: candidate.index } satisfies PersistedVerifierRunLaunchMetadata | undefined;
	}

	return undefined;
}

export function assertNotVerifierAttemptSession(sessionFile: string, cwd: string) {
	const attempt = markedAttempt(sessionFile) ?? sidecarAttempt(sessionFile) ?? recordedAttempt(sessionFile, cwd);

	if (!attempt) return;

	throw new Error(
		`Cannot resume session ${sessionFile}: it is attempt w${attempt.index} of the llm-as-a-verifier run ${attempt.runId}; ` +
			"attempt sessions are not resumable. Launch the agent again for follow-up work.",
	);
}
