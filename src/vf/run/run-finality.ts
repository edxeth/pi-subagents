import type { ProcessIdentity } from "../../worktree/liveness.ts";
import { isLegacyVerifiedRun, isTerminalRunState, readVerifiedRunManifest, type VerifiedRunManifest } from "./types.ts";

export const RETRYABLE_VERIFICATION_FAILURE_CODES = [
	"verifier-failed",
	"degenerate-scores",
	"comparison-count",
	"cache",
] as const;

type RunOutcome = Pick<VerifiedRunManifest, "state" | "result">;

type VerifiedRunPhase = "live" | "halted" | "cleaning" | "done";

export function isRetryableFailureCode(code: string | undefined) {
	return RETRYABLE_VERIFICATION_FAILURE_CODES.some((retryable) => retryable === code);
}

export function isVerifiedRunFinal(run: RunOutcome) {
	if (run.state === "completed" || run.state === "cancelled") return true;

	if (run.state !== "failed") return false;

	return !isRetryableFailureCode(run.result?.failure?.code);
}

export function verifiedRunPhase(run: RunOutcome & Pick<VerifiedRunManifest, "version">) {
	if (!isTerminalRunState(run.state)) return "live" satisfies VerifiedRunPhase;

	if (isLegacyVerifiedRun(run)) return "done" satisfies VerifiedRunPhase;

	if (!isVerifiedRunFinal(run)) return "halted" satisfies VerifiedRunPhase;

	const cleaned = run.result === null || run.result.attempts !== undefined;

	return (cleaned ? "done" : "cleaning") satisfies VerifiedRunPhase;
}

export interface RecordedAttempt {
	index: number;
	branch: string;
	identity: ProcessIdentity | null;
}

type AttemptRunState = { final: false } | { final: true; attempt: RecordedAttempt | undefined };

export function readAttemptRunState(owner: { runId: string; runDir: string }, childId: string) {
	let manifest: VerifiedRunManifest;

	try {
		manifest = readVerifiedRunManifest(owner.runDir);
	} catch {
		// WARNING: the sweep deletes the folders of a final run, so a record nobody can read counts as not final.
		return { final: false } satisfies AttemptRunState;
	}

	if (manifest.runId !== owner.runId || !isVerifiedRunFinal(manifest)) {
		return { final: false } satisfies AttemptRunState;
	}

	const spec = manifest.request.candidates.find((candidate) => candidate.childId === childId);

	if (spec === undefined) return { final: true, attempt: undefined } satisfies AttemptRunState;

	const runtime = manifest.candidates.find((candidate) => candidate.index === spec.index);
	const identity = runtime && runtime.pgid > 0 ? { pid: runtime.pid ?? runtime.pgid, pgid: runtime.pgid } : null;

	return {
		final: true,
		attempt: { index: spec.index, branch: spec.internalBranch, identity },
	} satisfies AttemptRunState;
}
