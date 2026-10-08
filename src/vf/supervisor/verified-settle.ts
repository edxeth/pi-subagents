import { createHash } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findLastSubagentOutputWithSource, getEntries } from "../../session/session.ts";
import { flattenSessionTrace } from "../flatten.ts";
import { defaultVerifierCachePath, runVerifierSelect } from "../verifier/bridge.ts";
import type { VerifierSelectResponse } from "../verifier/bridge-contract.ts";
import { snapshotCandidateWorktree, type CandidateSnapshot, type CandidateWorktree } from "../worktrees.ts";
import type { VerifiedCandidateRuntime, VerifiedRunManifest, VerifiedRunSelection } from "../run/types.ts";

/**
 * Settle phases of a verified fan-out run, executed by the detached
 * supervisor once every candidate process is gone (ticket 07):
 * snapshot each candidate's worktree, flatten its session to a trace, collapse
 * exact duplicates, require two distinct completed candidates, then rank the
 * traces with the ticket-05 bridge and record the winner. Every failure is a
 * structured run failure — a winner is never fabricated.
 */

export interface SettledCandidate {
	spec: VerifiedRunManifest["request"]["candidates"][number];
	runtime: VerifiedCandidateRuntime;
	/** Exit-0 process (or adopted-with-report) that produced a session. */
	completed: boolean;
	report: string;
	trace: string | null;
	snapshot: CandidateSnapshot | null;
	snapshotError?: string;
	distinctKey: string | null;
}

export class SettleAbort extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "SettleAbort";
		this.code = code;
	}
}

function extractCandidateReport(sessionFile: string): string {
	try {
		const output = findLastSubagentOutputWithSource(getEntries(sessionFile));

		return output?.summary ?? "";
	} catch {
		return "";
	}
}

function flattenCandidateTrace(sessionFile: string): string {
	const flattened = flattenSessionTrace(sessionFile);

	return flattened.text;
}

/** Snapshot + flatten every settled candidate; completed requires exit 0 (or an adopted session with a report). */
export function settleCandidates(manifest: VerifiedRunManifest): SettledCandidate[] {
	return manifest.request.candidates.map((spec) => {
		const runtime = requireCandidateRuntime(manifest, spec);
		const completed = candidateCompleted(spec, runtime);
		const report = completed ? extractCandidateReport(spec.sessionFile) : "";

		const { snapshot, snapshotError } = completed
			? snapshotCandidate(manifest, spec)
			: { snapshot: null, snapshotError: undefined };

		const trace = completed && !snapshotError ? safeTrace(manifest, spec.index, spec.sessionFile) : null;
		const reportHash = createHash("sha256").update(report).digest("hex");

		return {
			spec,
			runtime,
			completed: completed && !snapshotError,
			report,
			trace,
			snapshot,
			snapshotError,
			distinctKey: distinctSettledKey(completed, snapshot, snapshotError, reportHash),
		};
	});
}

function requireCandidateRuntime(
	manifest: VerifiedRunManifest,
	spec: VerifiedRunManifest["request"]["candidates"][number],
): VerifiedRunManifest["candidates"][number] {
	const runtime = manifest.candidates.find((entry) => entry.index === spec.index);

	if (!runtime) {
		throw new SettleAbort(
			"candidate-record-missing",
			`run ${manifest.runId}: no runtime record for candidate w${spec.index}`,
		);
	}

	if (!runtime.settled) {
		throw new SettleAbort("candidate-unsettled", `run ${manifest.runId}: candidate w${spec.index} is not settled`);
	}

	return runtime;
}

/** Completed requires exit 0, or an adopted session (no exit code, no error) with a recorded session file. */
function candidateCompleted(
	spec: VerifiedRunManifest["request"]["candidates"][number],
	runtime: VerifiedRunManifest["candidates"][number],
): boolean {
	const exitedOk = runtime.exitCode === 0;
	const adoptedWithReport = runtime.exitCode === null && runtime.error === undefined;

	return (exitedOk || adoptedWithReport) && spec.sessionFile.length > 0;
}

/** The candidate's worktree snapshot, or the error that replaced it. */
interface CandidateSnapshotOutcome {
	snapshot: CandidateSnapshot | null;
	snapshotError?: string;
}

function snapshotCandidate(
	manifest: VerifiedRunManifest,
	spec: VerifiedRunManifest["request"]["candidates"][number],
): CandidateSnapshotOutcome {
	try {
		return { snapshot: snapshotCandidateWorktree(worktreeFor(manifest, spec)) };
	} catch (error) {
		return { snapshot: null, snapshotError: error instanceof Error ? error.message : String(error) };
	}
}

/** Distinctness key only for a fully snapshotted candidate; duplicates collapse by tree hash + report hash. */
function distinctSettledKey(
	completed: boolean,
	snapshot: CandidateSnapshot | null,
	snapshotError: string | undefined,
	reportHash: string,
): string | null {
	return completed && snapshot && !snapshotError ? `${snapshot.treeHash}:${reportHash}` : null;
}

function worktreeFor(
	manifest: VerifiedRunManifest,
	spec: VerifiedRunManifest["request"]["candidates"][number],
): CandidateWorktree {
	return {
		runId: manifest.runId,
		index: spec.index,
		repoRoot: manifest.request.sourceRepo,
		path: spec.worktree,
		branch: spec.internalBranch,
		baseCommit: manifest.request.baseCommit,
	};
}

function safeTrace(manifest: VerifiedRunManifest, index: number, sessionFile: string): string | null {
	try {
		return flattenCandidateTrace(sessionFile);
	} catch (error) {
		throw new SettleAbort(
			"trace-flatten-failed",
			`run ${manifest.runId}: flattening candidate w${index} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

interface CollapsedCandidates {
	distinct: SettledCandidate[];
	collapsed: number[];
	equivalences: Array<{ candidate: number; equivalentTo: number }>;
}

/** Collapse exact duplicates (tree hash + report hash); returns distinct representatives in index order. */
export function collapseDuplicates(settled: SettledCandidate[]): CollapsedCandidates {
	const byKey = new Map<string, SettledCandidate>();
	const collapsed: number[] = [];
	const equivalences: Array<{ candidate: number; equivalentTo: number }> = [];

	for (const candidate of settled) {
		if (!candidate.completed || !candidate.distinctKey) continue;
		const existing = byKey.get(candidate.distinctKey);

		if (existing) {
			collapsed.push(candidate.spec.index);
			equivalences.push({ candidate: candidate.spec.index, equivalentTo: existing.spec.index });
		} else {
			byKey.set(candidate.distinctKey, candidate);
		}
	}

	return { distinct: [...byKey.values()], collapsed, equivalences };
}

export function writeTraceArtifacts(runDir: string, settled: SettledCandidate[]): string[] {
	const paths: string[] = [];

	for (const candidate of settled) {
		if (!candidate.completed || !candidate.trace) continue;
		const file = join(runDir, "traces", `w${candidate.spec.index}.txt`);
		mkdirSync(join(runDir, "traces"), { recursive: true });
		writeFileSync(file, candidate.trace, "utf8");
		paths.push(file);
	}

	return paths;
}

export interface SelectionOutcome {
	selection: VerifiedRunSelection;
	response: VerifierSelectResponse;
}

/** Rank distinct completed candidates with the real bridge; any failure aborts the run (never a fabricated winner). */
/** The bridge asked for fewer than two genuinely different attempts. */
function insufficientCandidatesError(
	manifest: VerifiedRunManifest,
	distinct: SettledCandidate[],
	collapsed: number[],
): SettleAbort {
	const equivalenceNote =
		collapsed.length > 0
			? ` All ${distinct.length + collapsed.length} finished attempts made the same code and report.`
			: "";

	return new SettleAbort(
		"insufficient-distinct-candidates",
		`run ${manifest.runId} failed: only ${distinct.length} different finished attempt(s); at least two are required, so nothing was applied.${equivalenceNote}`,
	);
}

/** The select request the bridge receives for this run. */
function selectRequestFor(manifest: VerifiedRunManifest, runDir: string, distinct: SettledCandidate[]) {
	return {
		problem: manifest.request.taskPrompt,
		candidates: distinct.map((candidate) => candidate.trace ?? ""),
		criteriaPath: manifest.request.verifier.criteriaPath,
		model: manifest.request.verifier.model,
		thinking: manifest.request.verifier.thinking,
		cachePath: defaultVerifierCachePath(runDir),
		env: manifest.request.verifier.env,
		mockVerifier: manifest.request.verifier.mockVerifier ?? null,
	};
}

/** Ranking orders translated back to spec indices; unknown orders read as -1. */
function rankingInSpecIndices(distinct: SettledCandidate[], response: VerifierSelectResponse): number[] {
	const indexMap = new Map(distinct.map((candidate, order) => [order, candidate.spec.index]));

	return response.ranking.map((order) => orDefault(indexMap.get(order), -1));
}

/** Snapshot facts of the winning attempt, blank when no snapshot was captured. */
function winnerSnapshotFields(winner: SettledCandidate) {
	return {
		winnerCommit: orDefault(winner.snapshot?.commit, ""),
		winnerTreeHash: orDefault(winner.snapshot?.treeHash, ""),
		winnerChanged: orDefault(winner.snapshot?.changed, false),
	};
}

/** First defined value, or the fallback: the normalization this file repeats on verifier output. */
function orDefault<T>(value: T | null | undefined, fallback: T): T {
	return value ?? fallback;
}

/** Verifier usage normalized to token counts. */
function selectionUsage(response: VerifierSelectResponse): VerifiedRunSelection["usage"] {
	return {
		calls: response.usage.calls,
		inputTokens: orDefault(response.usage.input_tokens, 0),
		outputTokens: orDefault(response.usage.output_tokens, 0),
	};
}

export async function selectWinner(
	manifest: VerifiedRunManifest,
	runDir: string,
	distinct: SettledCandidate[],
	collapsed: number[],
	equivalences: Array<{ candidate: number; equivalentTo: number }>,
	options: { signal?: AbortSignal } = {},
): Promise<SelectionOutcome> {
	if (distinct.length < 2) throw insufficientCandidatesError(manifest, distinct, collapsed);

	const response = await runVerifierSelect(selectRequestFor(manifest, runDir, distinct), {
		signal: options.signal,
		cwd: runDir,
	});

	const winner = distinct[response.winnerIndex];

	if (!winner) {
		throw new SettleAbort(
			"winner-out-of-range",
			`bridge returned winnerIndex ${response.winnerIndex} outside the distinct set`,
		);
	}

	const selection: VerifiedRunSelection = {
		winnerIndex: winner.spec.index,
		ranking: rankingInSpecIndices(distinct, response),
		scores: response.scores,
		criteria: response.criteria,
		model: response.model,
		winnerSessionFile: winner.spec.sessionFile,
		winnerWorktree: winner.spec.worktree,
		winnerBranch: winner.spec.internalBranch,
		...winnerSnapshotFields(winner),
		winnerScore: orDefault(response.scores[response.ranking.indexOf(response.winnerIndex)], 0),
		winnerReport: winner.report,
		winnerTrace: orDefault(winner.trace, ""),
		usage: selectionUsage(response),
		distinctCandidates: distinct.length,
		collapsed,
		equivalences,
		runnerUpSessionFiles: distinct.flatMap((candidate) =>
			candidate.spec.index === winner.spec.index ? [] : [candidate.spec.sessionFile],
		),
	};

	return { selection, response };
}
