import { isThinkingLevel } from "../agents/model-refs.ts";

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

export function parseLibraryReasoningEffort(word: string) {
	return EFFORT_ALIASES.get(word.toLowerCase());
}

class VerifierModelError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "VerifierModelError";
	}
}

interface NormalizedVerifierModelRef {
	provider: string | null;
	modelId: string;
	thinking: LibraryReasoningEffort | null;
	normalizedRef: string;
}

export function normalizeVerifierModelRef(ref: string) {
	const trimmed = ref.trim();

	if (!trimmed) throw new VerifierModelError("Verifier model ref is empty.");

	const { main, thinking } = splitThinkingSuffix(ref, trimmed);
	const { provider, modelId } = splitProviderModel(ref, main);

	if (!modelId) throw new VerifierModelError(`Verifier model ref ${JSON.stringify(ref)} has an empty model id.`);
	const normalizedRef = `${provider ? `${provider}/` : ""}${modelId}${thinking ? `:${thinking}` : ""}`;

	return { provider, modelId, thinking, normalizedRef } satisfies NormalizedVerifierModelRef;
}

interface SplitThinking {
	main: string;
	thinking: LibraryReasoningEffort | null;
}

function splitThinkingSuffix(ref: string, trimmed: string) {
	const colon = trimmed.lastIndexOf(":");

	if (colon === -1) return { main: trimmed, thinking: null } satisfies SplitThinking;

	const suffix = trimmed.slice(colon + 1).trim();
	const effort = parseLibraryReasoningEffort(suffix);

	if (effort) return { main: trimmed.slice(0, colon).trim(), thinking: effort } satisfies SplitThinking;

	if (suffix && !isThinkingLevel(suffix.toLowerCase()))
		return { main: trimmed, thinking: null } satisfies SplitThinking;

	throw new VerifierModelError(
		`Verifier model ref ${JSON.stringify(ref)} has an invalid :thinking suffix. Use one of ${LIBRARY_REASONING_EFFORTS.join(", ")}.`,
	);
}

interface SplitProviderModel {
	provider: string | null;
	modelId: string;
}

function splitProviderModel(ref: string, main: string) {
	const slash = main.indexOf("/");

	if (slash === -1) return { provider: null, modelId: main } satisfies SplitProviderModel;

	const provider = main.slice(0, slash).trim();
	const modelId = main.slice(slash + 1).trim();

	if (!provider || !modelId) {
		throw new VerifierModelError(`Verifier model ref ${JSON.stringify(ref)} has an empty provider or model id.`);
	}

	return { provider, modelId } satisfies SplitProviderModel;
}
