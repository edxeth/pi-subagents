import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export function parseAllowedModels(raw: string | undefined) {
	if (!raw?.trim()) return [];

	return raw
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

export interface ModelRefParts {
	model: string;
	thinking?: string;
}

export function modelRefParts(model: string | undefined, thinking: string | undefined) {
	return model ? { model, thinking } : undefined;
}

function formatModelRefParts(parts: ModelRefParts) {
	return parts.thinking ? `${parts.model}:${parts.thinking}` : parts.model;
}

export type IsKnownModel = (ref: string) => boolean;

interface ModelIdRegistry {
	getAvailable(): Array<{ provider: string; id: string }>;
}

export function registeredModelCheck(modelRegistry: ModelIdRegistry | undefined) {
	if (!modelRegistry) return undefined;
	let registered: Set<string> | undefined;

	return (ref: string) => {
		registered ??= new Set(
			modelRegistry.getAvailable().flatMap((candidate) => [candidate.id, `${candidate.provider}/${candidate.id}`]),
		);

		return registered.has(ref);
	};
}

const PI_THINKING_LEVELS: Record<ModelThinkingLevel, true> = {
	off: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};

export function isThinkingLevel(value: string) {
	return Object.hasOwn(PI_THINKING_LEVELS, value);
}

export function splitModelRef(ref: string, isKnownModel?: IsKnownModel) {
	const idx = ref.lastIndexOf(":");

	if (idx === -1) return { model: ref };
	const thinking = ref.slice(idx + 1);

	if (!isThinkingLevel(thinking) || isKnownModel?.(ref)) return { model: ref };

	return { model: ref.slice(0, idx), thinking };
}

interface SplitModelRefThinking {
	model: string | undefined;
	thinking: string | undefined;
	explicitThinking: boolean;
}

export function splitModelRefThinking(
	model: string | undefined,
	fallbackThinking: string | undefined,
	isKnownModel?: IsKnownModel,
) {
	if (!model) return { model, thinking: fallbackThinking, explicitThinking: false } satisfies SplitModelRefThinking;
	const split = splitModelRef(model, isKnownModel);

	return (
		split.thinking === undefined
			? { model, thinking: fallbackThinking, explicitThinking: false }
			: { model: split.model, thinking: split.thinking, explicitThinking: true }
	) satisfies SplitModelRefThinking;
}

export function buildModelRef(model: string | undefined, thinking: string | undefined, isKnownModel?: IsKnownModel) {
	const trimmedModel = model?.trim();

	if (!trimmedModel) return undefined;

	if (splitModelRef(trimmedModel, isKnownModel).thinking) return trimmedModel;
	const trimmedThinking = thinking?.trim();

	return trimmedThinking ? `${trimmedModel}:${trimmedThinking}` : trimmedModel;
}

function isModelAllowed(effective: ModelRefParts, allowed: ModelRefParts) {
	if (allowed.model !== effective.model) return false;

	return !allowed.thinking || allowed.thinking === effective.thinking;
}

export function assertModelAllowed(
	effective: ModelRefParts | undefined,
	allowedModelsRaw: string | undefined,
	agentName: string | undefined,
	implicitAllowed: ModelRefParts[] = [],
	isKnownModel?: IsKnownModel,
) {
	const explicitAllowedModels = parseAllowedModels(allowedModelsRaw);

	if (explicitAllowedModels.length === 0) return;

	if (!effective) {
		throw new Error(`Agent '${agentName ?? "subagent"}' defines allowed-models but no model was resolved.`);
	}

	const allowed = [...implicitAllowed, ...explicitAllowedModels.map((entry) => splitModelRef(entry, isKnownModel))];

	if (allowed.some((entry) => isModelAllowed(effective, entry))) return;
	const allowedRefs = [...implicitAllowed.map(formatModelRefParts), ...explicitAllowedModels];

	throw new Error(
		`Model '${formatModelRefParts(effective)}' is not allowed for agent '${agentName ?? "subagent"}'. ` +
			`Allowed models: ${allowedRefs.join(", ")}.`,
	);
}
