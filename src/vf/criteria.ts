import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveVerifierCandidateCount } from "../agents/verifier-candidates.ts";
import { findAgentAsset } from "./agent-asset-lookup.ts";

export const BUILTIN_VERIFIER_CRITERIA_NAMES = ["generic", "code-change", "research"] as const;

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
