import type { ProcessIdentity } from "../../worktree/liveness.ts";
import {
	isLegacyVerifiedRun,
	isTerminalRunState,
	readVerifiedRunManifest,
	type VerifiedCandidateRuntime,
	type VerifiedRunManifest,
} from "./types.ts";
import { RETRYABLE_VERIFICATION_FAILURE_CODES } from "../verifier/bridge-contract.ts";

type RunOutcome = Pick<VerifiedRunManifest, "state" | "result">;

type VerifiedRunPhase = "live" | "halted" | "cleaning" | "done";

export function isRetryableFailureCode(code: string | undefined) {
	return code !== undefined && RETRYABLE_VERIFICATION_FAILURE_CODES.includes(code);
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

export function attemptIdentity({ pid, pgid }: Pick<VerifiedCandidateRuntime, "pid" | "pgid">) {
	return pgid > 0 ? ({ pid: pid ?? pgid, pgid } satisfies ProcessIdentity) : null;
}

export interface RecordedAttempt {
	runId: string;
	index: number;
	branch: string;
	identity: ProcessIdentity | null;
}

type AttemptRunState = { final: false } | { final: true; runId: string; attempt: RecordedAttempt | undefined };

export function readAttemptRunState(owner: { runId: string; runDir: string }, childId: string) {
	let manifest: VerifiedRunManifest;

	try {
		manifest = readVerifiedRunManifest(owner.runDir);
	} catch {
		// WARNING: the sweep deletes the folders of a final run, so a record nobody can read counts as not final.
		return { final: false } satisfies AttemptRunState;
	}

	const { runId } = manifest;

	if (runId !== owner.runId || !isVerifiedRunFinal(manifest)) {
		return { final: false } satisfies AttemptRunState;
	}

	const spec = manifest.request.candidates.find((candidate) => candidate.childId === childId);

	if (spec === undefined) return { final: true, runId, attempt: undefined } satisfies AttemptRunState;

	const runtime = manifest.candidates.find((candidate) => candidate.index === spec.index);
	const identity = runtime ? attemptIdentity(runtime) : null;

	return {
		final: true,
		runId,
		attempt: { runId, index: spec.index, branch: spec.internalBranch, identity },
	} satisfies AttemptRunState;
}
