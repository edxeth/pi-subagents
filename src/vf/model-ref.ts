/**
 * Verifier model refs (`provider/model[:thinking]`).
 *
 * Split from verifier-profile.ts so agent-definition parsing can validate
 * `llm-as-a-verifier-model` without importing the profile resolver (which
 * reads agent config dirs and would cycle back into definitions).
 */

/** Reasoning efforts the library's `DEEPSEEK_EFFORT` setting understands. */
const LIBRARY_REASONING_EFFORTS = ["off", "low", "high", "max"] as const;

export type LibraryReasoningEffort = (typeof LIBRARY_REASONING_EFFORTS)[number];

const EFFORT_ALIASES = new Map<string, LibraryReasoningEffort>([
	["off", "off"],
	["disabled", "off"],
	["none", "off"],
	["low", "low"],
	["high", "high"],
	["max", "max"],
]);

/** The library effort a `thinking` word names (case-insensitive, aliases included), or undefined. */
export function parseLibraryReasoningEffort(word: string): LibraryReasoningEffort | undefined {
	return EFFORT_ALIASES.get(word.toLowerCase());
}

class VerifierModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifierModelError";
	}
}

export interface NormalizedVerifierModelRef {
	/** Provider prefix as written (`deepseek` in `deepseek/deepseek-v4-flash`), if any. */
	provider: string | null;
	/** Plain library model id: provider prefix and `:thinking` suffix stripped. */
	modelId: string;
	/** Reasoning effort translated from a `:thinking` suffix, if present. */
	thinking: LibraryReasoningEffort | null;
	/** Canonical display form (`deepseek/deepseek-v4-flash:high`). */
	normalizedRef: string;
}

/**
 * Normalize a `provider/model[:thinking]` ref to what the library accepts:
 * a plain model id. The library forwards the model string verbatim
 * (`resolve_model`), so a prefixed or suffixed ref would be rejected upstream.
 */
export function normalizeVerifierModelRef(ref: string): NormalizedVerifierModelRef {
	const trimmed = ref.trim();

	if (!trimmed) throw new VerifierModelError("Verifier model ref is empty.");

	const { main, thinking } = splitThinkingSuffix(ref, trimmed);
	const { provider, modelId } = splitProviderModel(ref, main);

	if (!modelId) throw new VerifierModelError(`Verifier model ref ${JSON.stringify(ref)} has an empty model id.`);
	const normalizedRef = `${provider ? `${provider}/` : ""}${modelId}${thinking ? `:${thinking}` : ""}`;

	return { provider, modelId, thinking, normalizedRef };
}

/** The model ref with its `:thinking` suffix peeled off. */
interface SplitThinking {
	main: string;
	thinking: LibraryReasoningEffort | null;
}

/** Split a trailing `:thinking` suffix into its reasoning effort; the absence of a colon means no suffix. */
function splitThinkingSuffix(ref: string, trimmed: string): SplitThinking {
	const colon = trimmed.lastIndexOf(":");

	if (colon === -1) return { main: trimmed, thinking: null };

	const suffix = trimmed.slice(colon + 1).trim();
	const effort = parseLibraryReasoningEffort(suffix);

	if (!effort) {
		throw new VerifierModelError(
			`Verifier model ref ${JSON.stringify(ref)} has an invalid :thinking suffix. Use one of ${LIBRARY_REASONING_EFFORTS.join(", ")}.`,
		);
	}

	return { main: trimmed.slice(0, colon).trim(), thinking: effort };
}

/** The provider-scoped model id. */
interface SplitProviderModel {
	provider: string | null;
	modelId: string;
}

/** Split `provider/model`; a bare model keeps a null provider. */
function splitProviderModel(ref: string, main: string): SplitProviderModel {
	if (!main.includes("/")) return { provider: null, modelId: main };

	const parts = main.split("/").map((part) => part.trim());

	if (parts.length !== 2) {
		throw new VerifierModelError(
			`Verifier model ref ${JSON.stringify(ref)} must be provider/model or model (got ${parts.length} "/"-separated parts).`,
		);
	}

	if (!parts[0] || !parts[1]) {
		throw new VerifierModelError(`Verifier model ref ${JSON.stringify(ref)} has an empty provider or model id.`);
	}

	return { provider: parts[0], modelId: parts[1] };
}
