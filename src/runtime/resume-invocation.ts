import { assertModelAllowed, buildModelRef, splitModelRef } from "../agents/model-refs.ts";
import { parseEnvString } from "../launch/env.ts";
import type { ModelRegistryLike } from "../launch/child-launch-plan.ts";
import { normalizeModelRef, resolveAvailableModelRef } from "../launch/prep.ts";
import { resolveHerdrPlacementPolicy, resolveZellijPlacementPolicy } from "../mux.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";

function splitResumeModelRef(
	model: string,
	fallbackThinking: string | undefined,
): { model: string; thinking: string | undefined; explicitThinking: boolean } {
	const split = splitModelRef(model);

	return split.thinking === undefined
		? { model, thinking: fallbackThinking, explicitThinking: false }
		: { model: split.model, thinking: split.thinking, explicitThinking: true };
}

export function resolveResumeHerdrPlacementPolicy(
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	parentPolicy: string | undefined,
): ReturnType<typeof resolveHerdrPlacementPolicy> | undefined {
	const agentPolicy = parseEnvString(launchMetadata?.env).PI_SUBAGENT_HERDR_PLACEMENT;

	if (agentPolicy !== undefined) return resolveHerdrPlacementPolicy(agentPolicy);

	if (parentPolicy !== undefined) return resolveHerdrPlacementPolicy(parentPolicy);

	return launchMetadata?.herdrPlacementPolicy;
}

export function resolveResumeZellijPlacementPolicy(
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	parentPolicy: string | undefined,
): ReturnType<typeof resolveZellijPlacementPolicy> | undefined {
	const agentPolicy = parseEnvString(launchMetadata?.env).PI_SUBAGENT_ZELLIJ_PLACEMENT;

	if (agentPolicy !== undefined) return resolveZellijPlacementPolicy(agentPolicy);

	if (parentPolicy !== undefined) return resolveZellijPlacementPolicy(parentPolicy);

	return launchMetadata?.zellijPlacementPolicy;
}

/** An override the stored policy refuses is recorded as ignored, never applied. */
function deniedModelOverride(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
): StoredSubagentLaunchMetadata {
	const deniedOverride: StoredSubagentLaunchMetadata = { ...launchMetadata };

	if (requestedModel) deniedOverride.ignoredModelOverride = requestedModel;

	if (requestedThinking) deniedOverride.ignoredThinkingOverride = requestedThinking;

	return deniedOverride;
}

/** Model refs the stored launch already implied and must keep allowing. */
function implicitAllowedRefs(launchMetadata: StoredSubagentLaunchMetadata): string[] {
	const implicitDefaultRef = buildModelRef(launchMetadata.definitionModel, launchMetadata.definitionThinking);

	if (implicitDefaultRef) return [implicitDefaultRef];

	if (launchMetadata.modelSource === "parent" && launchMetadata.modelRef) return [launchMetadata.modelRef];

	return [];
}

/** First defined value, or the default: the optional-field pattern this file repeats. */
function orDefault<T>(value: T | undefined, fallback: T | undefined): T | undefined {
	return value ?? fallback;
}

/** The model facts an applied resume override writes back. */
interface ResumeOverrideModel {
	effectiveModel: StoredSubagentLaunchMetadata["model"];
	effectiveThinking: StoredSubagentLaunchMetadata["thinking"];
	effectiveModelRef: StoredSubagentLaunchMetadata["modelRef"];
}

/**
 * Resolve the requested model/thinking against the registry and the stored
 * allowlist. Throws when a thinking override has no persisted model to attach to.
 */
/** The model the override attaches to: the request, the stored ref, or the stored model. */
function persistedBaseModel(launchMetadata: StoredSubagentLaunchMetadata, requestedModel: string | undefined) {
	return requestedModel ?? launchMetadata.modelRef ?? launchMetadata.model;
}

function resolveOverrideModel(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
	modelRegistry: ModelRegistryLike | undefined,
): ResumeOverrideModel {
	const baseModel = persistedBaseModel(launchMetadata, requestedModel);

	if (!baseModel) {
		throw new Error("Cannot apply thinking override without a persisted model.");
	}

	const requested = splitResumeModelRef(baseModel, orDefault(requestedThinking, launchMetadata.thinking));
	const explicitThinking = requested.explicitThinking || requestedThinking != null;

	const resolved = resolveAvailableModelRef(
		requested.model,
		requested.thinking,
		explicitThinking,
		modelRegistry,
		launchMetadata.modelRef,
	);

	const { effectiveModel, effectiveThinking, effectiveModelRef } = normalizeModelRef(resolved.model, resolved.thinking);

	assertModelAllowed(
		effectiveModelRef,
		launchMetadata.allowedModels,
		launchMetadata.name,
		implicitAllowedRefs(launchMetadata),
	);

	return { effectiveModel, effectiveThinking, effectiveModelRef };
}

/** The stored record re-stamped with the applied override. */
function overriddenMetadata(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
	models: {
		effectiveModel: string | undefined;
		effectiveThinking: string | undefined;
		effectiveModelRef: string | undefined;
	},
): StoredSubagentLaunchMetadata {
	const overridden: StoredSubagentLaunchMetadata = {
		...launchMetadata,
		timestamp: new Date().toISOString(),
		model: models.effectiveModel,
		thinking: models.effectiveThinking,
		modelRef: models.effectiveModelRef,
		modelSource: "resume-override",
	};

	if (requestedModel) overridden.requestedModelOverride = requestedModel;

	if (requestedThinking) overridden.requestedThinkingOverride = requestedThinking;

	return overridden;
}

export function resolveResumeLaunchMetadataForInvocation(
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	requestedModel: string | undefined,
	requestedThinking?: string,
	modelRegistry?: ModelRegistryLike,
): StoredSubagentLaunchMetadata | undefined {
	if (!launchMetadata || (!requestedModel && !requestedThinking)) return launchMetadata;

	if (launchMetadata.allowModelOverride === false) {
		return deniedModelOverride(launchMetadata, requestedModel, requestedThinking);
	}

	const models = resolveOverrideModel(launchMetadata, requestedModel, requestedThinking, modelRegistry);

	return overriddenMetadata(launchMetadata, requestedModel, requestedThinking, models);
}

export function mergeResumeInvocationMetadata(
	launchMetadata: StoredSubagentLaunchMetadata,
	laterMetadata: StoredSubagentLaunchMetadata,
): StoredSubagentLaunchMetadata {
	return {
		...launchMetadata,
		...laterMetadata,
		// A child can append metadata to its own session. Keep grant authority
		// anchored to the first launch entry while allowing later entries to
		// carry legitimate invocation changes such as model and thinking.
		spawnBudget: launchMetadata.spawnBudget,
		spawnableAgents: launchMetadata.spawnableAgents,
		denyTools: launchMetadata.denyTools,
	};
}
