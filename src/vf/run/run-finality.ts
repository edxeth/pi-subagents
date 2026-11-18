import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import type { ProcessIdentity } from "../../worktree/liveness.ts";

export const RETRYABLE_VERIFICATION_FAILURE_CODES = [
	"verifier-failed",
	"degenerate-scores",
	"comparison-count",
	"cache",
] as const;

interface RunOutcome {
	state: string;
	result: { failure: { code: string } | null } | null;
}

export function isRetryableFailureCode(code: string | undefined) {
	return RETRYABLE_VERIFICATION_FAILURE_CODES.some((retryable) => retryable === code);
}

export function isVerifiedRunFinal(run: RunOutcome) {
	if (run.state === "completed" || run.state === "cancelled") return true;

	if (run.state !== "failed") return false;

	return !isRetryableFailureCode(run.result?.failure?.code);
}

interface FinalRunOutcome extends RunOutcome {
	result: (NonNullable<RunOutcome["result"]> & { attempts?: ReadonlyArray<{ index: number }> }) | null;
}

export function isFinalCleanupPending(run: FinalRunOutcome) {
	return isVerifiedRunFinal(run) && run.result !== null && run.result.attempts === undefined;
}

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

export interface RecordedAttempt {
	index: number;
	branch: string;
	identity: ProcessIdentity | null;
}

type AttemptRunState = { final: false } | { final: true; attempt: RecordedAttempt | undefined };

export async function readAttemptRunState(owner: { runId: string; runDir: string }, childId: string) {
	let parsed: unknown;

	try {
		parsed = JSON.parse(await readFile(join(owner.runDir, "manifest.json"), "utf8"));
	} catch {
		return { final: false } satisfies AttemptRunState;
	}

	if (!Value.Check(RUN_RECORD_VIEW_SCHEMA, parsed) || parsed.runId !== owner.runId)
		return { final: false } satisfies AttemptRunState;

	if (!isVerifiedRunFinal(parsed)) return { final: false } satisfies AttemptRunState;

	const spec = parsed.request.candidates.find((candidate) => candidate.childId === childId);

	if (spec === undefined) return { final: true, attempt: undefined } satisfies AttemptRunState;

	const runtime = parsed.candidates.find((candidate) => candidate.index === spec.index);
	const identity = runtime && runtime.pgid > 0 ? { pid: runtime.pid ?? runtime.pgid, pgid: runtime.pgid } : null;

	return {
		final: true,
		attempt: { index: spec.index, branch: spec.internalBranch, identity },
	} satisfies AttemptRunState;
}
