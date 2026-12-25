import { Type, type Static, type TSchema } from "typebox";
import { Value } from "typebox/value";
import {
	readJsonNumber,
	readJsonObject,
	readJsonString,
	type JsonObject,
	type JsonValue,
} from "../../session/session-json.ts";

const VERIFICATION_FAILED = { runCode: "verifier-failed", retryable: true } as const;

const VERIFIER_FAILURES = {
	"malformed-request": VERIFICATION_FAILED,
	credentials: { runCode: "credentials", retryable: false },
	criteria: VERIFICATION_FAILED,
	"verifier-error": VERIFICATION_FAILED,
	capability: { runCode: "capability", retryable: false },
	"degenerate-scores": { runCode: "degenerate-scores", retryable: true },
	"comparison-count": { runCode: "comparison-count", retryable: true },
	cache: { runCode: "cache", retryable: true },
	timeout: VERIFICATION_FAILED,
	cancelled: VERIFICATION_FAILED,
	spawn: VERIFICATION_FAILED,
	protocol: VERIFICATION_FAILED,
	runtime: VERIFICATION_FAILED,
} as const;

export type VerifierBridgeErrorKind = keyof typeof VERIFIER_FAILURES;

function isVerifierBridgeErrorKind(kind: string): kind is VerifierBridgeErrorKind {
	return Object.hasOwn(VERIFIER_FAILURES, kind);
}

export function readVerifierBridgeErrorKind(kind: string) {
	return isVerifierBridgeErrorKind(kind) ? kind : undefined;
}

export const RETRYABLE_VERIFICATION_FAILURE_CODES: readonly string[] = [
	...new Set(Object.values(VERIFIER_FAILURES).flatMap(({ runCode, retryable }) => (retryable ? [runCode] : []))),
];

export function selectionFailureCode(kind: VerifierBridgeErrorKind) {
	return VERIFIER_FAILURES[kind].runCode;
}

export function probeFailureCode(kind: VerifierBridgeErrorKind) {
	const { runCode, retryable } = VERIFIER_FAILURES[kind];

	return retryable ? "probe-failed" : runCode;
}

const EXIT_CODE_KINDS = new Map<number | null, VerifierBridgeErrorKind>([
	[2, "malformed-request"],
	[3, "credentials"],
	[6, "capability"],
	[22, "criteria"],
]);

export function kindOfExitCode(exitCode: number | null) {
	return EXIT_CODE_KINDS.get(exitCode) ?? "verifier-error";
}

export interface VerifierBridgeErrorDetail {
	repairSteps?: string[];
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

export const GENERIC_DOOR = { baseUrlVar: "OPENAI_BASE_URL", apiKeyVar: "OPENAI_API_KEY" } as const;

export const PROVIDER_DOOR_KEY_VARS: ReadonlyMap<string, string> = new Map([
	["deepseek", "DEEPSEEK_API_KEY"],
	["gemini", "VERTEX_API_KEY"],
]);

export const VERIFIER_INTERFACE_VARS: readonly string[] = [
	GENERIC_DOOR.baseUrlVar,
	GENERIC_DOOR.apiKeyVar,
	...PROVIDER_DOOR_KEY_VARS.values(),
	"DEEPSEEK_EFFORT",
	"DEEPSEEK_MAX_TOKENS",
];

export const MOCK_VERIFIER_SCHEMA = Type.Union([Type.Object({}), Type.Null()]);

export interface MockVerifierConfig {
	goodMarker?: string;
	midMarker?: string;
	failCalls?: boolean;
	sleepSeconds?: number;
	logFile?: string;
	flatScores?: boolean;
	stripLogprobs?: boolean;
	degradeForSelect?: boolean;
}

export interface VerifierSettings {
	model: string;
	thinking?: string | null;
	criteriaPath: string;
	env?: Record<string, string>;
	mockVerifier?: MockVerifierConfig | null;
}

export interface VerifierSelectRequest extends VerifierSettings {
	problem: string;
	candidates: string[];
	cachePath?: string | null;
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

export type VerifierSelectResponse = Static<typeof SELECT_RESPONSE_SCHEMA>;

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

function blankTextProblems(fields: Record<string, string>) {
	return Object.entries(fields).flatMap(([name, text]) => (text?.trim() ? [] : [`${name} must be a non-empty string`]));
}

function candidateProblems(candidates: string[]) {
	if (candidates.length === 0) return ["candidates must be a non-empty array"];

	return candidates.flatMap((trace, index) =>
		trace.trim() ? [] : [`candidates[${index}] must be a non-empty string`],
	);
}

function assertRequest(kind: "select" | "probe", problems: string[]) {
	if (problems.length === 0) return;

	throw new VerifierBridgeError("malformed-request", `invalid ${kind} request: ${problems.join("; ")}`);
}

function verifierPayloadFields(verifier: VerifierSettings) {
	return {
		model: verifier.model,
		thinking: verifier.thinking ?? null,
		criteriaPath: verifier.criteriaPath,
		env: verifier.env ?? {},
		mockVerifier: verifier.mockVerifier ?? null,
	};
}

export function buildSelectPayload(request: VerifierSelectRequest) {
	const { problem, candidates, criteriaPath, model } = request;

	assertRequest("select", [
		...blankTextProblems({ problem }),
		...candidateProblems(candidates),
		...blankTextProblems({ criteriaPath, model }),
	]);

	return {
		kind: "select",
		problem,
		candidates,
		cachePath: request.cachePath ?? null,
		nEvaluations: 4,
		pivots: 2,
		seed: 0,
		maxWorkers: null,
		...verifierPayloadFields(request),
	} as const;
}

export function buildProbePayload(verifier: VerifierSettings) {
	const { model, criteriaPath } = verifier;

	assertRequest("probe", blankTextProblems({ model, criteriaPath }));

	return { kind: "probe", ...verifierPayloadFields(verifier) } as const;
}

export type VerifierRunnerPayload = ReturnType<typeof buildSelectPayload> | ReturnType<typeof buildProbePayload>;

function hasText(value: JsonValue | undefined) {
	return Boolean(readJsonString(value));
}

function isCandidateIndex(index: number | undefined, candidateCount: number) {
	return index !== undefined && Number.isInteger(index) && index >= 0 && index < candidateCount;
}

function lacksCallCount(response: JsonObject) {
	return readJsonNumber(readJsonObject(response.usage).calls) === undefined;
}

interface ResponseRule {
	problem: string;
	failed: (response: JsonObject) => boolean;
}

function selectResponseRules(candidateCount: number) {
	return [
		{
			problem: "response is not an ok select result",
			failed: (r) => r.ok !== true || r.kind !== "select",
		},
		{
			problem: "winnerIndex is not a valid candidate index",
			failed: (r) => !isCandidateIndex(readJsonNumber(r.winnerIndex), candidateCount),
		},
		{
			problem: "ranking is not a permutation of the candidate indices",
			failed: (r) =>
				!Array.isArray(r.ranking) ||
				r.ranking.length !== candidateCount ||
				new Set(r.ranking).size !== candidateCount ||
				r.ranking.map(readJsonNumber).some((index) => index !== undefined && !isCandidateIndex(index, candidateCount)),
		},
		{
			problem: "scores must be one number per candidate",
			failed: (r) =>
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
			failed: (r) =>
				readJsonNumber(r.nComparisons) === undefined || readJsonNumber(r.expectedComparisons) === undefined,
		},
		{ problem: "model echo missing", failed: (r) => !hasText(r.model) },
		{ problem: "usage block missing", failed: lacksCallCount },
	] satisfies ResponseRule[];
}

function lacksEntries(value: JsonValue | undefined) {
	return !Array.isArray(value) || value.length === 0;
}

const PROBE_RESPONSE_RULES: readonly ResponseRule[] = [
	{
		problem: "response is not an ok probe result",
		failed: (r) => r.ok !== true || r.kind !== "probe",
	},
	{ problem: "model echo missing", failed: (r) => !hasText(r.model) },
	{
		problem: "coverage block missing",
		failed: (r) => {
			const { scoreA, scoreB } = readJsonObject(r.coverage);

			return lacksEntries(scoreA) || lacksEntries(scoreB);
		},
	},
	{
		problem: "canary block missing",
		failed: (r) => {
			const { goodScore, badScore, margin } = readJsonObject(r.canary);

			return [goodScore, badScore, margin].some((score) => readJsonNumber(score) === undefined);
		},
	},
	{ problem: "usage block missing", failed: lacksCallCount },
];

function checkedResponse<Schema extends TSchema>(
	kind: "select" | "probe",
	schema: Schema,
	rules: readonly ResponseRule[],
	response: JsonValue,
) {
	const fields = readJsonObject(response);
	const problems = rules.flatMap((rule) => (rule.failed(fields) ? [rule.problem] : []));

	if (problems.length === 0) {
		if (Value.Check(schema, response)) return response;

		problems.push("response fields have the wrong types");
	}

	throw new VerifierBridgeError("protocol", `${kind} response failed validation: ${problems.join("; ")}`);
}

export function validateSelectResponse(response: JsonValue, candidateCount: number) {
	return checkedResponse("select", SELECT_RESPONSE_SCHEMA, selectResponseRules(candidateCount), response);
}

export function validateProbeResponse(response: JsonValue) {
	return checkedResponse("probe", PROBE_RESPONSE_SCHEMA, PROBE_RESPONSE_RULES, response);
}
