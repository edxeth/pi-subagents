import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ProcessIdentity } from "../../worktree/liveness.ts";

/**
 * When an LLM-as-a-Verifier run is final, and what the
 * leftover sweep needs to know about one attempt of it. Attempt folders stay
 * while the run record is not final, whatever the supervisor's process state:
 * a dead supervisor is not final, because its run can still be replaced and
 * retried. Final means the winner was handed back (`completed`), the user
 * cancelled the run (`cancelled`), or the recorded failure is not retryable.
 *
 * A leaf module: Node and typebox only, so `src/worktree/sweep.ts`, which
 * must stay free of Pi imports, can read run records through it.
 */

/**
 * Failure codes that left every candidate settled with its traces and
 * worktrees preserved: selection alone can be retried (the retry never
 * re-runs candidates). Everything else needs a fresh launch.
 */
export const RETRYABLE_VERIFICATION_FAILURE_CODES = [
	"verifier-failed",
	"degenerate-scores",
	"comparison-count",
	"cache",
] as const;

/** The parts of a run record that decide whether it is final. */
interface RunOutcome {
	state: string;
	result: { failure: { code: string } | null } | null;
}

export function isRetryableFailureCode(code: string | undefined): boolean {
	return RETRYABLE_VERIFICATION_FAILURE_CODES.some((retryable) => retryable === code);
}

/** Whether the run record is final: handed back, cancelled, or failed without a retry. The supervisor removes attempt folders only then. */
export function isVerifiedRunFinal(run: RunOutcome): boolean {
	if (run.state === "completed" || run.state === "cancelled") return true;

	if (run.state !== "failed") return false;

	return !isRetryableFailureCode(run.result?.failure?.code);
}

/** A final run outcome together with what its attempt cleanup wrote. */
interface FinalRunOutcome extends RunOutcome {
	result: (NonNullable<RunOutcome["result"]> & { attempts?: ReadonlyArray<{ index: number }> }) | null;
}

/**
 * Whether a version-4 run is final but its attempt cleanup has not finished.
 * The supervisor records the final outcome (with the winner's handoff) before
 * it removes any attempt folder, and writes `result.attempts` only once every
 * attempt is finished; a replacement supervisor finishes such a run's cleanup
 * and never runs selection again. Legacy runs (versions 2 and 3) have no
 * attempt cleanup: the caller excludes them.
 */
export function isFinalCleanupPending(run: FinalRunOutcome): boolean {
	return isVerifiedRunFinal(run) && run.result !== null && run.result.attempts === undefined;
}

/** What the sweep reads of `<runDir>/manifest.json`; the writer stores a superset (`types.ts`). */
const RUN_RECORD_VIEW_SCHEMA = Type.Object({
	runId: Type.String(),
	state: Type.String(),
	request: Type.Object({
		candidates: Type.Array(
			Type.Object({ index: Type.Integer(), internalBranch: Type.String(), childId: Type.Optional(Type.String()) }),
		),
	}),
	candidates: Type.Array(
		Type.Object({ index: Type.Integer(), pid: Type.Union([Type.Integer(), Type.Null()]), pgid: Type.Integer() }),
	),
	result: Type.Union([
		Type.Null(),
		Type.Object({ failure: Type.Union([Type.Null(), Type.Object({ code: Type.String() })]) }),
	]),
});

/** One attempt as its run record describes it. */
export interface RecordedAttempt {
	/** 1-based attempt index. */
	index: number;
	/** The attempt branch the run record names. */
	branch: string;
	/** The attempt process the supervisor spawned (it leads its own group), or null when none was recorded. */
	identity: ProcessIdentity | null;
}

export type AttemptRunState =
	/** The run record is missing, unreadable, names another run, or is not final: the folder stays. */
	| { final: false }
	/** The run is final; `attempt` is undefined when the record lists no attempt with this child id. */
	| { final: true; attempt: RecordedAttempt | undefined };

/**
 * The state of run `owner.runId` from its record in `owner.runDir`, for the
 * attempt with child id `childId`. A record that is missing, unreadable, or
 * names another run counts as not final.
 */
export async function readAttemptRunState(
	owner: { runId: string; runDir: string },
	childId: string,
): Promise<AttemptRunState> {
	let parsed: unknown;

	try {
		parsed = JSON.parse(await readFile(join(owner.runDir, "manifest.json"), "utf8"));
	} catch {
		// Missing or torn: not proof of anything, so the folder stays.
		return { final: false };
	}

	if (!Value.Check(RUN_RECORD_VIEW_SCHEMA, parsed) || parsed.runId !== owner.runId) return { final: false };

	if (!isVerifiedRunFinal(parsed)) return { final: false };

	const spec = parsed.request.candidates.find((candidate) => candidate.childId === childId);

	if (spec === undefined) return { final: true, attempt: undefined };

	const runtime = parsed.candidates.find((candidate) => candidate.index === spec.index);
	// Attempts are spawned detached, so the process leads its own group: pid and pgid agree.
	const identity = runtime && runtime.pgid > 0 ? { pid: runtime.pid ?? runtime.pgid, pgid: runtime.pgid } : null;

	return { final: true, attempt: { index: spec.index, branch: spec.internalBranch, identity } };
}
