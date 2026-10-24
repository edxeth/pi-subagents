import { resolve } from "node:path";
import { readSubagentLaunchMetadataEntries } from "../../session/launch-metadata-reader.ts";
import type { PersistedVerifierRunLaunchMetadata } from "../../session/session-files.ts";
import { readVerifierAttemptSidecar } from "../../session/verifier-attempt-sidecar.ts";
import { listVerifiedRuns } from "./client.ts";
import { verifiedRunsBaseDir } from "./launch.ts";
import { readVerifiedRunManifest } from "./types.ts";

/**
 * Attempt sessions of an llm-as-a-verifier run are not resumable (plan
 * decision 16): their run owns the attempt folder and branch until it is
 * final, and follow-up work is a new launch. The decision comes from the
 * target session, never from the caller's environment.
 */

/** The attempt named by the session's launch metadata, which the fan-out launch writes (`src/vf/run/launch.ts`). */
function markedAttempt(sessionFile: string): PersistedVerifierRunLaunchMetadata | undefined {
	return readSubagentLaunchMetadataEntries(sessionFile).find((entry) => entry.verifierRun)?.verifierRun;
}

/** The attempt the session's sidecar names; the launch writes it in every session mode, standalone too. */
function sidecarAttempt(sessionFile: string): PersistedVerifierRunLaunchMetadata | undefined {
	try {
		return readVerifierAttemptSidecar(sessionFile) ?? undefined;
	} catch (error) {
		// A damaged marker still marks an attempt: refuse rather than resume it as an ordinary child.
		throw new Error(
			`Cannot resume session ${sessionFile}: ${error instanceof Error ? error.message : String(error)}; ` +
				"the session may be an llm-as-a-verifier attempt, which is not resumable. Nothing was changed.",
			{ cause: error },
		);
	}
}

/**
 * Best effort for attempt sessions launched before attempts carried their own
 * marker: the attempt whose run record lists the session. Only the run
 * records of `cwd`'s project are searched, so it misses an attempt resumed
 * from another project and an attempt whose run folder was deleted; such an
 * old session can still be resumed. An entry that is not a readable run
 * record is not a run and is skipped, as session-start adoption skips it.
 */
function recordedAttempt(sessionFile: string, cwd: string): PersistedVerifierRunLaunchMetadata | undefined {
	const target = resolve(sessionFile);

	for (const runDir of listVerifiedRuns(verifiedRunsBaseDir(cwd))) {
		let manifest;

		try {
			manifest = readVerifiedRunManifest(runDir);
		} catch {
			continue;
		}

		const candidate = manifest.request.candidates.find((spec) => resolve(spec.sessionFile) === target);

		if (candidate) return { runId: manifest.runId, index: candidate.index };
	}

	return undefined;
}

/** Refuse to resume a verifier attempt session, before anything is changed. */
export function assertNotVerifierAttemptSession(sessionFile: string, cwd: string): void {
	const attempt = markedAttempt(sessionFile) ?? sidecarAttempt(sessionFile) ?? recordedAttempt(sessionFile, cwd);

	if (!attempt) return;

	throw new Error(
		`Cannot resume session ${sessionFile}: it is attempt w${attempt.index} of the llm-as-a-verifier run ${attempt.runId}; ` +
			"attempt sessions are not resumable. Launch the agent again for follow-up work.",
	);
}
