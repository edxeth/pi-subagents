export const MIN_VERIFIER_CANDIDATES = 2;

export const DEFAULT_VERIFIER_CANDIDATES = 3;

export const VERIFIER_CANDIDATES_ENV_VAR = "PI_SUBAGENT_LLM_VERIFIER_CANDIDATES";

export class VerifierCandidatesError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifierCandidatesError";
	}
}

function requireCandidateCount(count: number, setting: string, given: string) {
	if (Number.isSafeInteger(count) && count >= MIN_VERIFIER_CANDIDATES) return count;

	throw new VerifierCandidatesError(`${setting} must be an integer >= ${MIN_VERIFIER_CANDIDATES} (got ${given}).`);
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
