import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	readJsonNumber,
	readJsonObject,
	readJsonString,
	type JsonObject,
	type JsonValue,
} from "../../session/session-json.ts";

const VERIFIER_BRIDGE_ERROR_KINDS = [
	"malformed-request",
	"credentials",
	"criteria",
	"verifier-error",
	"capability",
	"degenerate-scores",
	"comparison-count",
	"cache",
	"timeout",
	"cancelled",
	"spawn",
	"protocol",
	"runtime",
] as const;

export type VerifierBridgeErrorKind = (typeof VERIFIER_BRIDGE_ERROR_KINDS)[number];

/** The bridge error kind a runner-reported kind string names, or undefined for an unknown string. */
export function readVerifierBridgeErrorKind(kind: string): VerifierBridgeErrorKind | undefined {
	return VERIFIER_BRIDGE_ERROR_KINDS.find((known) => known === kind);
}

/** Structured context some bridge failures carry beyond their message. */
export interface VerifierBridgeErrorDetail {
	/** Operator steps that repair a broken managed runtime (kind "runtime"). */
	repairSteps?: string[];
	/** Why the runner's stdout broke the one-NDJSON-line protocol. */
	protocol?: string;
}

interface VerifierBridgeErrorOptions {
	exitCode?: number | null;
	detail?: VerifierBridgeErrorDetail;
	stderrTail?: string;
}

export class VerifierBridgeError extends Error {
	readonly kind: VerifierBridgeErrorKind;
	readonly exitCode: number | null;
	readonly detail: VerifierBridgeErrorDetail | undefined;
	readonly stderrTail: string | undefined;

	constructor(kind: VerifierBridgeErrorKind, message: string, options: VerifierBridgeErrorOptions = {}) {
		super(message);
		this.name = "VerifierBridgeError";
		this.kind = kind;
		this.exitCode = options.exitCode ?? null;
		this.detail = options.detail;
		this.stderrTail = options.stderrTail;
	}
}

/**
 * Reader schema for a mock verifier setting: a JSON object or null, exactly the
 * runner's own contract. The runner coerces individual fields itself, so they
 * are not re-typed here.
 */
export const MOCK_VERIFIER_SCHEMA = Type.Union([Type.Object({}), Type.Null()]);

/** Configuration for the in-process mock verifier (test seam; never set by production paths). */
export interface MockVerifierConfig {
	/** Trace marker that should score best (letter A). */
	goodMarker?: string;
	/** Trace marker that should score middling (letter C). */
	midMarker?: string;
	/** Make every backend call raise (tests on_error="raise" propagation). */
	failCalls?: boolean;
	/** Simulate a slow backend (deadline tests). */
	sleepSeconds?: number;
	/** Append one JSON line per backend call (proves the model reached every call). */
	logFile?: string;
	/** Every letter distribution uniform: the backend cannot discriminate (scores 0.5/0.5). */
	flatScores?: boolean;
	/** Answer with text score letters but no logprob distributions (logprob-less proxy). */
	stripLogprobs?: boolean;
	/** Discriminate for the probe, then go flat for the tournament (a proxy that degraded after preflight). */
	degradeForSelect?: boolean;
}

export interface VerifierSelectRequest {
	problem: string;
	candidates: string[];
	/** Absolute path to the criteria file. */
	criteriaPath: string;
	/** Plain library model id (provider prefix / :thinking already stripped). */
	model: string;
	/** Library reasoning effort ("off" | "low" | "high" | "max"). */
	thinking?: string | null;
	/** Repeated verifications per criterion. Default 4; 8 in benchmark mode. */
	nEvaluations?: number;
	/** Benchmark mode doubles n_evaluations to 8 when nEvaluations is unset. */
	benchmark?: boolean;
	pivots?: number;
	seed?: number;
	maxWorkers?: number | null;
	/** Score cache path; see defaultVerifierCachePath. */
	cachePath?: string | null;
	/** Verifier profile env block (credentials), merged over the process env. */
	env?: Record<string, string>;
	/** Test seam: run the tournament against the mock backend instead of a real one. */
	mockVerifier?: MockVerifierConfig | null;
}

/**
 * Token usage the library reports. Only `calls` is validated by the bridge;
 * the token counts are optional because the library owns their presence.
 */
export interface VerifierUsage {
	calls: number;
	input_tokens?: number;
	cached_input_tokens?: number;
	uncached_input_tokens?: number;
	output_tokens?: number;
	reasoning_tokens?: number;
	cache_hit_rate?: number;
}

const USAGE_SCHEMA = Type.Object({
	calls: Type.Number(),
	input_tokens: Type.Optional(Type.Number()),
	cached_input_tokens: Type.Optional(Type.Number()),
	uncached_input_tokens: Type.Optional(Type.Number()),
	output_tokens: Type.Optional(Type.Number()),
	reasoning_tokens: Type.Optional(Type.Number()),
	cache_hit_rate: Type.Optional(Type.Number()),
});

const NULLABLE_STRING_SCHEMA = Type.Union([Type.String(), Type.Null()]);

const SELECT_RESPONSE_SCHEMA = Type.Object({
	ok: Type.Literal(true),
	kind: Type.Literal("select"),
	model: Type.String(),
	thinking: Type.Optional(NULLABLE_STRING_SCHEMA),
	winnerIndex: Type.Number(),
	ranking: Type.Array(Type.Number()),
	scores: Type.Array(Type.Number()),
	criteria: Type.Array(Type.String()),
	nComparisons: Type.Number(),
	expectedComparisons: Type.Number(),
	usage: USAGE_SCHEMA,
	cache: Type.Optional(Type.Union([Type.Object({ path: Type.String(), bytes: Type.Number() }), Type.Null()])),
	elapsedMs: Type.Optional(Type.Number()),
});

const CRITERION_SCHEMA = Type.Object({ id: Type.String(), name: Type.String(), description: Type.String() });

const PREVIEW_RESPONSE_SCHEMA = Type.Object({
	ok: Type.Literal(true),
	kind: Type.Literal("preview"),
	criteriaPath: Type.String(),
	groundTruthNote: Type.String(),
	criteria: Type.Array(CRITERION_SCHEMA),
});

const PROBE_RESPONSE_SCHEMA = Type.Object({
	ok: Type.Literal(true),
	kind: Type.Literal("probe"),
	model: Type.String(),
	thinking: Type.Optional(NULLABLE_STRING_SCHEMA),
	coverage: Type.Object({ scoreA: Type.Array(Type.String()), scoreB: Type.Array(Type.String()) }),
	canary: Type.Object({ goodScore: Type.Number(), badScore: Type.Number(), margin: Type.Number() }),
	usage: USAGE_SCHEMA,
	elapsedMs: Type.Optional(Type.Number()),
});

export interface VerifierSelectResponse {
	ok: true;
	kind: "select";
	model: string;
	thinking?: string | null;
	winnerIndex: number;
	ranking: number[];
	scores: number[];
	criteria: string[];
	nComparisons: number;
	expectedComparisons: number;
	usage: VerifierUsage;
	cache?: { path: string; bytes: number } | null;
	elapsedMs?: number;
}

export interface PreviewCriteriaResponse {
	ok: true;
	kind: "preview";
	criteriaPath: string;
	groundTruthNote: string;
	criteria: Array<{ id: string; name: string; description: string }>;
}

/** Preflight capability probe (ticket 06): one real scoring call that the
 * backend must answer with discriminating A-T score-token logprobs. */
export interface VerifierProbeRequest {
	/** Plain library model id (provider prefix / `:thinking` already stripped). */
	model: string;
	thinking?: string | null;
	/** Absolute path of the criteria file (validated, first criterion used). */
	criteriaPath: string;
	/** Verifier profile env block (credentials), merged over the process env. */
	env?: Record<string, string>;
	/** Test seam: run the probe against the mock backend instead of a real one. */
	mockVerifier?: MockVerifierConfig | null;
}

export interface VerifierProbeResponse {
	ok: true;
	kind: "probe";
	model: string;
	thinking?: string | null;
	coverage: { scoreA: string[]; scoreB: string[] };
	canary: { goodScore: number; badScore: number; margin: number };
	usage: VerifierUsage;
	elapsedMs?: number;
}

export function assertSelectRequest(request: VerifierSelectRequest): void {
	const problems: string[] = [];

	if (!request.problem?.trim()) problems.push("problem must be a non-empty string");

	if (!Array.isArray(request.candidates) || request.candidates.length === 0) {
		problems.push("candidates must be a non-empty array");
	} else {
		request.candidates.forEach((trace, index) => {
			if (!readJsonString(trace)?.trim()) problems.push(`candidates[${index}] must be a non-empty string`);
		});
	}

	if (!request.criteriaPath?.trim()) problems.push("criteriaPath must be a non-empty string");

	if (!request.model?.trim()) problems.push("model must be a non-empty string");

	if (problems.length > 0) {
		throw new VerifierBridgeError("malformed-request", `invalid select request: ${problems.join("; ")}`);
	}
}

/** Positive-length check shared by the select and probe validators: a string with content. */
function hasText(value: JsonValue | undefined): boolean {
	return Boolean(readJsonString(value));
}

/** A named first-order fault a select response can have, checked before schema typing. */
interface SelectResponseRule {
	problem: string;
	failed: (response: JsonObject, candidateCount: number) => boolean;
}

const SELECT_RESPONSE_RULES: readonly SelectResponseRule[] = [
	{
		problem: "response is not an ok select result",
		failed: (r) => r.ok !== true || r.kind !== "select",
	},
	{
		problem: "winnerIndex is not a valid candidate index",
		failed: (r, candidateCount) => {
			const winnerIndex = readJsonNumber(r.winnerIndex);

			return (
				winnerIndex === undefined || !Number.isInteger(winnerIndex) || winnerIndex < 0 || winnerIndex >= candidateCount
			);
		},
	},
	{
		problem: "ranking is not a permutation of the candidate indices",
		failed: (r, candidateCount) =>
			!Array.isArray(r.ranking) || r.ranking.length !== candidateCount || new Set(r.ranking).size !== candidateCount,
	},
	{
		problem: "scores must be one number per candidate",
		failed: (r, candidateCount) =>
			!Array.isArray(r.scores) ||
			r.scores.length !== candidateCount ||
			r.scores.some((score) => readJsonNumber(score) === undefined),
	},
	{
		problem: "criteria must be a non-empty string array",
		failed: (r) =>
			!Array.isArray(r.criteria) || r.criteria.length === 0 || r.criteria.some((criterion) => !hasText(criterion)),
	},
	{
		problem: "comparison counts missing",
		failed: (r) => readJsonNumber(r.nComparisons) === undefined || readJsonNumber(r.expectedComparisons) === undefined,
	},
	{ problem: "model echo missing", failed: (r) => !hasText(r.model) },
	{ problem: "usage block missing", failed: (r) => readJsonNumber(readJsonObject(r.usage).calls) === undefined },
];

export function validateSelectResponse(response: JsonValue, candidateCount: number): VerifierSelectResponse {
	const r = readJsonObject(response);
	const problems = SELECT_RESPONSE_RULES.flatMap((rule) => (rule.failed(r, candidateCount) ? [rule.problem] : []));

	// The checks above name the first-order faults; the schema then proves the
	// whole typed shape (including optional fields' types) before it is returned.
	if (problems.length === 0) {
		if (Value.Check(SELECT_RESPONSE_SCHEMA, response)) return response;
		problems.push("response fields have the wrong types");
	}

	throw new VerifierBridgeError("protocol", `select response failed validation: ${problems.join("; ")}`);
}

/** Validate a criteria-preview response: ok preview result with at least one criterion. */
export function validatePreviewResponse(response: JsonValue): PreviewCriteriaResponse | undefined {
	const r = readJsonObject(response);

	if (r.ok !== true || r.kind !== "preview") return undefined;

	if (!Array.isArray(r.criteria) || r.criteria.length === 0) {
		throw new VerifierBridgeError("protocol", "preview response carried no criteria");
	}

	if (!Value.Check(PREVIEW_RESPONSE_SCHEMA, response)) {
		throw new VerifierBridgeError("protocol", "preview response fields have the wrong types");
	}

	return response;
}

/** The JSON object the runner reads from stdin for a select request. */
export interface VerifierSelectPayload {
	kind: "select";
	problem: string;
	candidates: string[];
	criteriaPath: string;
	model: string;
	thinking: string | null;
	nEvaluations: number;
	pivots: number;
	seed: number;
	maxWorkers: number | null;
	cachePath: string | null;
	env: Record<string, string>;
	mockVerifier: MockVerifierConfig | null;
}

/** The JSON object the runner reads from stdin for a criteria preview. */
export interface VerifierPreviewPayload {
	kind: "preview";
	criteriaPath: string;
}

/** The JSON object the runner reads from stdin for a capability probe. */
export interface VerifierProbePayload {
	kind: "probe";
	model: string;
	thinking: string | null;
	criteriaPath: string;
	env: Record<string, string>;
	mockVerifier: MockVerifierConfig | null;
}

export type VerifierRunnerPayload = VerifierSelectPayload | VerifierPreviewPayload | VerifierProbePayload;

/** First defined value, or the default: the request-field default this file fills everywhere. */
function orDefault<T>(value: T | null | undefined, fallback: T): T {
	return value ?? fallback;
}

/** Sampling knobs the select run needs, with their defaults filled in. */
function selectSamplingOptions(request: VerifierSelectRequest) {
	return {
		nEvaluations: orDefault(request.nEvaluations, request.benchmark ? 8 : 4),
		pivots: orDefault(request.pivots, 2),
		seed: orDefault(request.seed, 0),
	};
}

/** Runner-side options: output shapes, parallelism, cache, and mock injection. */
function selectRunnerOptions(request: VerifierSelectRequest) {
	return {
		thinking: orDefault(request.thinking, null),
		maxWorkers: orDefault(request.maxWorkers, null),
		cachePath: orDefault(request.cachePath, null),
		env: orDefault(request.env, {}),
		mockVerifier: orDefault(request.mockVerifier, null),
	};
}

export function buildSelectPayload(request: VerifierSelectRequest): VerifierSelectPayload {
	return {
		kind: "select",
		problem: request.problem,
		candidates: request.candidates,
		criteriaPath: request.criteriaPath,
		model: request.model,
		...selectSamplingOptions(request),
		...selectRunnerOptions(request),
	};
}

export function assertProbeRequest(request: VerifierProbeRequest): void {
	const problems: string[] = [];

	if (!request.model?.trim()) problems.push("model must be a non-empty string");

	if (!request.criteriaPath?.trim()) problems.push("criteriaPath must be a non-empty string");

	if (problems.length > 0) {
		throw new VerifierBridgeError("malformed-request", `invalid probe request: ${problems.join("; ")}`);
	}
}

export function buildProbePayload(request: VerifierProbeRequest): VerifierProbePayload {
	return {
		kind: "probe",
		model: request.model,
		criteriaPath: request.criteriaPath,
		thinking: orDefault(request.thinking, null),
		env: orDefault(request.env, {}),
		mockVerifier: orDefault(request.mockVerifier, null),
	};
}

/** A named first-order fault a probe response can have, checked before schema typing. */
interface ProbeResponseRule {
	problem: string;
	failed: (response: JsonObject) => boolean;
}

const PROBE_RESPONSE_RULES: readonly ProbeResponseRule[] = [
	{
		problem: "response is not an ok probe result",
		failed: (r) => r.ok !== true || r.kind !== "probe",
	},
	{ problem: "model echo missing", failed: (r) => !hasText(r.model) },
	{
		problem: "coverage block missing",
		failed: (r) => {
			const coverage = readJsonObject(r.coverage);

			return (
				!Array.isArray(coverage.scoreA) ||
				coverage.scoreA.length === 0 ||
				!Array.isArray(coverage.scoreB) ||
				coverage.scoreB.length === 0
			);
		},
	},
	{
		problem: "canary block missing",
		failed: (r) => {
			const canary = readJsonObject(r.canary);

			return (
				readJsonNumber(canary.goodScore) === undefined ||
				readJsonNumber(canary.badScore) === undefined ||
				readJsonNumber(canary.margin) === undefined
			);
		},
	},
	{ problem: "usage block missing", failed: (r) => readJsonNumber(readJsonObject(r.usage).calls) === undefined },
];

export function validateProbeResponse(response: JsonValue): VerifierProbeResponse {
	const r = readJsonObject(response);
	const problems = PROBE_RESPONSE_RULES.flatMap((rule) => (rule.failed(r) ? [rule.problem] : []));

	// The checks above name the first-order faults; the schema then proves the
	// whole typed shape (including optional fields' types) before it is returned.
	if (problems.length === 0) {
		if (Value.Check(PROBE_RESPONSE_SCHEMA, response)) return response;
		problems.push("response fields have the wrong types");
	}

	throw new VerifierBridgeError("protocol", `probe response failed validation: ${problems.join("; ")}`);
}
