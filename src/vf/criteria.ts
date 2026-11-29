import { existsSync, readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentConfigDir, trustedProjectAgentsDir } from "../agents/definitions.ts";

export const BUILTIN_VERIFIER_CRITERIA_NAMES = ["generic", "code-change", "research"] as const;

type BuiltinVerifierCriteriaName = (typeof BUILTIN_VERIFIER_CRITERIA_NAMES)[number];

export const DEFAULT_VERIFIER_CANDIDATES = 3;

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

function getVerifierCriteriaDirs(baseCwd: string, trustedProjectCwd: string | null) {
	return [
		trustedProjectAgentsDir(baseCwd, trustedProjectCwd, "criteria"),
		join(getAgentConfigDir(), "agents", "criteria"),
	].filter((dir): dir is string => dir !== null);
}

interface ResolvedVerifierCriteria {
	kind: "builtin" | "path";
	name?: BuiltinVerifierCriteriaName;
	path: string;
	default: boolean;
}

function assertReadableCriteriaFile(path: string, raw: string) {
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
}

export function resolveVerifierCriteria(raw: string | undefined, baseCwd: string, trustedProjectCwd: string | null) {
	const value = raw?.trim();

	if (!value) {
		const name = "generic";
		const path = join(getPackagedCriteriaDir(), `${name}.md`);
		assertReadableCriteriaFile(path, "(default: generic)");

		return { kind: "builtin", name, path, default: true } satisfies ResolvedVerifierCriteria;
	}

	if (!value.includes("/") && !value.includes(".")) {
		const tried = getVerifierCriteriaDirs(baseCwd, trustedProjectCwd).map((dir) => join(dir, `${value}.md`));

		for (const path of tried) {
			if (existsSync(path)) {
				assertReadableCriteriaFile(path, value);

				return { kind: "path", path, default: false } satisfies ResolvedVerifierCriteria;
			}
		}

		const name = BUILTIN_VERIFIER_CRITERIA_NAMES.find((builtin) => builtin === value);

		if (name !== undefined) {
			const path = join(getPackagedCriteriaDir(), `${name}.md`);
			assertReadableCriteriaFile(path, value);

			return { kind: "builtin", name, path, default: false } satisfies ResolvedVerifierCriteria;
		}

		throw new VerifierCriteriaError(
			`llm-as-a-verifier-criteria ${JSON.stringify(raw)} matches no criteria file (tried ${tried.join(", ")}) ` +
				`and no built-in rubric (${BUILTIN_VERIFIER_CRITERIA_NAMES.join(", ")}). ` +
				'A value with "/" or a file extension is resolved as a path against the launch cwd.',
		);
	}

	const path = isAbsolute(value) ? value : resolve(baseCwd, value);
	assertReadableCriteriaFile(path, value);

	return { kind: "path", path, default: false } satisfies ResolvedVerifierCriteria;
}

export function resolveVerifierCandidateCount(explicit: number | undefined, env: NodeJS.ProcessEnv = process.env) {
	if (explicit !== undefined) {
		if (!Number.isSafeInteger(explicit) || explicit < 2) {
			throw new VerifierCriteriaError(`llm-as-a-verifier-candidates must be an integer >= 2 (got ${explicit}).`);
		}

		return explicit;
	}

	const raw = env[VERIFIER_CANDIDATES_ENV_VAR]?.trim();

	if (raw) {
		if (!/^\d+$/.test(raw) || !Number.isSafeInteger(Number(raw)) || Number(raw) < 2) {
			throw new VerifierCriteriaError(
				`${VERIFIER_CANDIDATES_ENV_VAR} must be an integer >= 2 (got ${JSON.stringify(raw)}).`,
			);
		}

		return Number(raw);
	}

	return DEFAULT_VERIFIER_CANDIDATES;
}

export interface VerifiedFanOutFrontmatter {
	llmAsVerifierCandidates?: number;
	llmAsVerifierModel?: string;
	llmAsVerifierCriteria?: string;
}

interface ResolvedVerifiedFanOut {
	candidates: number;
	modelOverride: string | null;
	criteria: ResolvedVerifierCriteria;
}

export function resolveVerifiedFanOutLaunch(
	fields: VerifiedFanOutFrontmatter,
	baseCwd: string,
	trustedProjectCwd: string | null,
	env: NodeJS.ProcessEnv = process.env,
) {
	return {
		candidates: resolveVerifierCandidateCount(fields.llmAsVerifierCandidates, env),
		modelOverride: fields.llmAsVerifierModel ?? null,
		criteria: resolveVerifierCriteria(fields.llmAsVerifierCriteria, baseCwd, trustedProjectCwd),
	} satisfies ResolvedVerifiedFanOut;
}
