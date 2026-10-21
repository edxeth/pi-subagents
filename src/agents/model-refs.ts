import type { ModelThinkingLevel } from "@earendil-works/pi-ai";

export function parseAllowedModels(raw: string | undefined): string[] {
	if (!raw?.trim()) return [];

	return raw
		.split(",")
		.map((entry) => entry.trim())
		.filter(Boolean);
}

/** A model ID and its separate thinking level. Keeping them apart avoids re-parsing a joined ref. */
export interface ModelRefParts {
	model: string;
	thinking?: string;
}

/** The parts of a resolved model, or undefined when no model was resolved. */
export function modelRefParts(model: string | undefined, thinking: string | undefined): ModelRefParts | undefined {
	return model ? { model, thinking } : undefined;
}

function formatModelRefParts(parts: ModelRefParts): string {
	return parts.thinking ? `${parts.model}:${parts.thinking}` : parts.model;
}

/**
 * Reports whether a whole ref is the ID of a registered model, as
 * `provider/id` or a bare `id`. Callers pass one when a model registry is
 * available, so a registered ID such as `engine:high` stays a model ID.
 */
export type IsKnownModel = (ref: string) => boolean;

/** The registry surface the check reads: Pi's `ModelRegistry.getAvailable()`. */
interface ModelIdRegistry {
	getAvailable(): Array<{ provider: string; id: string }>;
}

/**
 * The registry's exact model IDs as an `IsKnownModel` check, or undefined
 * without a registry. The registry is read on the first check, because only
 * a ref that ends with a thinking word needs it.
 */
export function registeredModelCheck(modelRegistry: ModelIdRegistry | undefined): IsKnownModel | undefined {
	if (!modelRegistry) return undefined;
	let registered: Set<string> | undefined;

	return (ref) => {
		registered ??= new Set(
			modelRegistry.getAvailable().flatMap((candidate) => [candidate.id, `${candidate.provider}/${candidate.id}`]),
		);

		return registered.has(ref);
	};
}

/**
 * Pi's thinking levels. Pi exports the type but no runtime list from its
 * package roots; keying the record by the type makes `tsc` fail when Pi adds
 * or removes a level.
 */
const PI_THINKING_LEVELS: Record<ModelThinkingLevel, true> = {
	off: true,
	minimal: true,
	low: true,
	medium: true,
	high: true,
	xhigh: true,
	max: true,
};

export function isThinkingLevel(value: string): boolean {
	return Object.hasOwn(PI_THINKING_LEVELS, value);
}

/**
 * Split Pi's provider/model[:thinking] syntax the way Pi's own `--model`
 * parser does: the text after the last colon is a thinking level only when it
 * is a Pi thinking level and the whole ref is not a registered model ID. Any
 * other colon tag (`qwen3:32b`, `:latest`, `:free`) stays part of the model ID.
 */
export function splitModelRef(ref: string, isKnownModel?: IsKnownModel): ModelRefParts {
	const idx = ref.lastIndexOf(":");

	if (idx === -1) return { model: ref };
	const thinking = ref.slice(idx + 1);

	if (!isThinkingLevel(thinking) || isKnownModel?.(ref)) return { model: ref };

	return { model: ref.slice(0, idx), thinking };
}

interface SplitModelRefThinking {
	model: string | undefined;
	thinking: string | undefined;
	/** The thinking level came from the model's own suffix, not from the fallback. */
	explicitThinking: boolean;
}

/** Split a requested model; without a thinking suffix, the fallback thinking level applies. */
export function splitModelRefThinking(
	model: string | undefined,
	fallbackThinking: string | undefined,
	isKnownModel?: IsKnownModel,
): SplitModelRefThinking {
	if (!model) return { model, thinking: fallbackThinking, explicitThinking: false };
	const split = splitModelRef(model, isKnownModel);

	return split.thinking === undefined
		? { model, thinking: fallbackThinking, explicitThinking: false }
		: { model: split.model, thinking: split.thinking, explicitThinking: true };
}

/**
 * Combine a model and a separate thinking level into one ref. If the model
 * string already carries a valid thinking suffix, it wins and `thinking` is
 * ignored. Returns undefined when no model is given.
 */
export function buildModelRef(
	model: string | undefined,
	thinking: string | undefined,
	isKnownModel?: IsKnownModel,
): string | undefined {
	const trimmedModel = model?.trim();

	if (!trimmedModel) return undefined;

	if (splitModelRef(trimmedModel, isKnownModel).thinking) return trimmedModel;
	const trimmedThinking = thinking?.trim();

	return trimmedThinking ? `${trimmedModel}:${trimmedThinking}` : trimmedModel;
}

/** Exact model identity: a different colon tag is a different model; an entry without thinking admits any level. */
function isModelAllowed(effective: ModelRefParts, allowed: ModelRefParts): boolean {
	if (allowed.model !== effective.model) return false;

	return !allowed.thinking || allowed.thinking === effective.thinking;
}

/**
 * Check the resolved model against `allowed-models`. The effective model and
 * the implicit entries arrive already split, so a joined ref is never
 * re-parsed; only the written allowlist entries are parsed here.
 */
export function assertModelAllowed(
	effective: ModelRefParts | undefined,
	allowedModelsRaw: string | undefined,
	agentName: string | undefined,
	implicitAllowed: ModelRefParts[] = [],
	isKnownModel?: IsKnownModel,
): void {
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
