import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findAgentAsset } from "./agent-asset-lookup.ts";

export const BUILTIN_VERIFIER_CRITERIA_NAMES = ["generic", "code-change", "research"] as const;

export const DEFAULT_VERIFIER_CANDIDATES = 3;

const MIN_VERIFIER_CANDIDATES = 2;

export const VERIFIER_CANDIDATES_ENV_VAR = "PI_SUBAGENT_LLM_VERIFIER_CANDIDATES";

export class VerifierCriteriaError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifierCriteriaError";
	}
}

export function getPackagedCriteriaDir() {
	return fileURLToPath(new URL("./criteria/", import.meta.url));
}

function packagedCriteriaPath(name: (typeof BUILTIN_VERIFIER_CRITERIA_NAMES)[number]) {
	return join(getPackagedCriteriaDir(), `${name}.md`);
}

function readableCriteriaFile(path: string, raw: string) {
	if (!existsSync(path)) {
		throw new VerifierCriteriaError(
			`llm-as-a-verifier-criteria ${JSON.stringify(raw)} does not resolve to an existing file (tried ${path}). Built-in names: ${BUILTIN_VERIFIER_CRITERIA_NAMES.join(", ")}. Relative paths resolve against the launch cwd.`,
		);
	}

	if (!statSync(path).isFile()) {
		throw new VerifierCriteriaError(
			`llm-as-a-verifier-criteria ${JSON.stringify(raw)} resolves to ${path}, which is not a file.`,
		);
	}

	if (readFileSync(path, "utf8").trim().length === 0) {
		throw new VerifierCriteriaError(
			`llm-as-a-verifier-criteria ${JSON.stringify(raw)} resolves to ${path}, which is empty.`,
		);
	}

	return path;
}

export function resolveVerifierCriteria(raw: string | undefined, baseCwd: string, trustedProjectCwd: string | null) {
	const value = raw?.trim();

	if (!value) return readableCriteriaFile(packagedCriteriaPath("generic"), "(default: generic)");

	if (value.includes("/") || value.includes("."))
		return readableCriteriaFile(isAbsolute(value) ? value : resolve(baseCwd, value), value);

	const { path, tried } = findAgentAsset("criteria", value, baseCwd, trustedProjectCwd);

	if (path !== undefined) return readableCriteriaFile(path, value);

	const builtin = BUILTIN_VERIFIER_CRITERIA_NAMES.find((name) => name === value);

	if (builtin !== undefined) return readableCriteriaFile(packagedCriteriaPath(builtin), value);

	throw new VerifierCriteriaError(
		`llm-as-a-verifier-criteria ${JSON.stringify(raw)} matches no criteria file (tried ${tried.join(", ")}) ` +
			`and no built-in rubric (${BUILTIN_VERIFIER_CRITERIA_NAMES.join(", ")}). ` +
			'A value with "/" or a file extension is resolved as a path against the launch cwd.',
	);
}

function requireCandidateCount(count: number, setting: string, given: string) {
	if (Number.isSafeInteger(count) && count >= MIN_VERIFIER_CANDIDATES) return count;

	throw new VerifierCriteriaError(`${setting} must be an integer >= ${MIN_VERIFIER_CANDIDATES} (got ${given}).`);
}

export function resolveVerifierCandidateCount(explicit: number | undefined) {
	if (explicit !== undefined) return requireCandidateCount(explicit, "llm-as-a-verifier-candidates", String(explicit));

	const raw = process.env[VERIFIER_CANDIDATES_ENV_VAR]?.trim();

	if (!raw) return DEFAULT_VERIFIER_CANDIDATES;

	return requireCandidateCount(
		/^\d+$/.test(raw) ? Number(raw) : Number.NaN,
		VERIFIER_CANDIDATES_ENV_VAR,
		JSON.stringify(raw),
	);
}

export interface VerifiedFanOutFrontmatter {
	llmAsVerifierCandidates?: number;
	llmAsVerifierModel?: string;
	llmAsVerifierCriteria?: string;
}

export function resolveVerifiedFanOutLaunch(
	fields: VerifiedFanOutFrontmatter,
	baseCwd: string,
	trustedProjectCwd: string | null,
) {
	return {
		candidates: resolveVerifierCandidateCount(fields.llmAsVerifierCandidates),
		modelOverride: fields.llmAsVerifierModel ?? null,
		criteriaPath: resolveVerifierCriteria(fields.llmAsVerifierCriteria, baseCwd, trustedProjectCwd),
	};
}
