import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findLastSubagentOutputWithSource, getEntries } from "../../session/session.ts";
import { flattenSessionTrace } from "../flatten.ts";
import { defaultVerifierCachePath, runVerifierSelect } from "../verifier/bridge.ts";
import type { VerifierSelectResponse } from "../verifier/bridge-contract.ts";
import {
	verifiedRunFilePaths,
	type VerifiedCandidateRuntime,
	type VerifiedCandidateSpec,
	type VerifiedRunManifest,
	type VerifiedRunResult,
	type VerifiedRunSelection,
} from "../run/types.ts";
import { attemptRuntime } from "./attempt-worktrees.ts";

export interface FinishedCandidate {
	spec: VerifiedCandidateSpec;
	capture: NonNullable<VerifiedCandidateRuntime["capture"]>;
	report: string;
	trace: string;
}

export class SettleAbort extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "SettleAbort";
		this.code = code;
	}
}

export function finishedCandidates(manifest: VerifiedRunManifest) {
	const finished: FinishedCandidate[] = [];

	for (const spec of manifest.request.candidates) {
		const runtime = requireSettledRuntime(manifest, spec);

		if (runtime.capture === undefined || !candidateCompleted(spec, runtime)) continue;
		finished.push({ spec, capture: runtime.capture, ...readFinishedSession(manifest, spec) });
	}

	return finished;
}

function requireSettledRuntime(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec) {
	const runtime = attemptRuntime(manifest, spec.index);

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

function candidateCompleted(spec: VerifiedCandidateSpec, runtime: VerifiedCandidateRuntime) {
	const exitedOk = runtime.exitCode === 0;
	const adoptedWithReport = runtime.exitCode === null && runtime.error === undefined;

	return (exitedOk || adoptedWithReport) && spec.sessionFile.length > 0;
}

function readFinishedSession(manifest: VerifiedRunManifest, spec: VerifiedCandidateSpec) {
	try {
		return {
			report: findLastSubagentOutputWithSource(getEntries(spec.sessionFile))?.summary ?? "",
			trace: flattenSessionTrace(spec.sessionFile),
		};
	} catch (error) {
		throw new SettleAbort(
			"trace-flatten-failed",
			`run ${manifest.runId}: flattening candidate w${spec.index} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export interface DistinctCandidates {
	distinct: FinishedCandidate[];
	equivalences: VerifiedRunSelection["equivalences"];
}

export function collapseDuplicates(finished: FinishedCandidate[]) {
	const byOutcome = new Map<string, FinishedCandidate>();
	const equivalences: DistinctCandidates["equivalences"] = [];

	for (const candidate of finished) {
		const outcome = `${candidate.capture.tree}:${candidate.report}`;
		const existing = byOutcome.get(outcome);

		if (existing) equivalences.push({ candidate: candidate.spec.index, equivalentTo: existing.spec.index });
		else byOutcome.set(outcome, candidate);
	}

	return { distinct: [...byOutcome.values()], equivalences } satisfies DistinctCandidates;
}

export function writeTraceArtifacts(runDir: string, finished: FinishedCandidate[]) {
	const { tracesDir } = verifiedRunFilePaths(runDir);

	if (finished.length > 0) mkdirSync(tracesDir, { recursive: true });

	return finished.map(({ spec, trace }) => {
		const file = join(tracesDir, `w${spec.index}.txt`);
		writeFileSync(file, trace, "utf8");

		return file;
	});
}

function insufficientCandidatesError(manifest: VerifiedRunManifest, { distinct, equivalences }: DistinctCandidates) {
	const equivalenceNote =
		equivalences.length > 0
			? ` All ${distinct.length + equivalences.length} finished attempts made the same code and report.`
			: "";

	return new SettleAbort(
		"insufficient-distinct-candidates",
		`run ${manifest.runId} failed: only ${distinct.length} different finished attempt(s); at least two are required, so no winner was handed back.${equivalenceNote}`,
	);
}

export async function selectWinner(
	manifest: VerifiedRunManifest,
	runDir: string,
	candidates: DistinctCandidates,
	signal: AbortSignal,
) {
	const { distinct, equivalences } = candidates;

	if (distinct.length < 2) throw insufficientCandidatesError(manifest, candidates);

	const response = await runVerifierSelect(
		{
			...manifest.request.verifier,
			problem: manifest.request.taskPrompt,
			candidates: distinct.map((candidate) => candidate.trace),
			cachePath: defaultVerifierCachePath(runDir),
		},
		{ signal, cwd: runDir },
	);

	const winner = distinct[response.winnerIndex];

	const selection: VerifiedRunSelection = {
		winnerIndex: winner.spec.index,
		ranking: response.ranking.map((order) => distinct[order].spec.index),
		scores: response.scores,
		criteria: response.criteria,
		model: response.model,
		winnerSessionFile: winner.spec.sessionFile,
		winnerWorktree: winner.spec.worktree,
		winnerBranch: winner.spec.internalBranch,
		winnerCommit: winner.capture.commit,
		winnerTreeHash: winner.capture.tree,
		winnerChanged: winner.capture.changed,
		winnerScore: response.scores[response.ranking.indexOf(response.winnerIndex)],
		winnerReport: winner.report,
		winnerTrace: winner.trace,
		usage: {
			calls: response.usage.calls,
			inputTokens: response.usage.input_tokens ?? 0,
			outputTokens: response.usage.output_tokens ?? 0,
		},
		distinctCandidates: distinct.length,
		collapsed: equivalences.map(({ candidate }) => candidate),
		equivalences,
		runnerUpSessionFiles: distinct.flatMap(({ spec }) => (spec === winner.spec ? [] : [spec.sessionFile])),
	};

	return { selection, response };
}

function runResult(
	startedAt: number,
	traces: string[],
	outcome: Pick<VerifiedRunResult, "ok" | "selection" | "failure">,
) {
	const { report, ranking } = verifiedRunFilePaths("");

	return {
		...outcome,
		apply: null,
		artifacts: { traces, report, ranking },
		elapsedMs: Date.now() - startedAt,
		finishedAt: new Date().toISOString(),
	} satisfies VerifiedRunResult;
}

export function completedResult(startedAt: number, selection: VerifiedRunSelection, traces: string[]) {
	return runResult(startedAt, traces, { ok: true, selection, failure: null });
}

export function failureResult(startedAt: number, code: string, message: string, traces: string[] = []) {
	return runResult(startedAt, traces, { ok: false, selection: null, failure: { code, message } });
}

export function writeResultArtifacts(runDir: string, winnerReport: string, response: VerifierSelectResponse) {
	const paths = verifiedRunFilePaths(runDir);
	writeFileSync(paths.report, winnerReport, "utf8");
	writeFileSync(paths.ranking, `${JSON.stringify(response, null, "\t")}\n`, "utf8");
}
