import {
	assertModelAllowed,
	type IsKnownModel,
	type ModelRefParts,
	modelRefParts,
	registeredModelCheck,
	splitModelRefThinking,
} from "../agents/model-refs.ts";
import { parseEnvString } from "../launch/env.ts";
import type { ModelRegistryLike } from "../launch/child-launch-plan.ts";
import { normalizeModelRef, resolveAvailableModelRef } from "../launch/prep.ts";
import { resolveHerdrPlacementPolicy, resolveZellijPlacementPolicy } from "../mux.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";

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

/** Models the stored launch already implied and must keep allowing. */
function implicitAllowedModels(
	launchMetadata: StoredSubagentLaunchMetadata,
	isKnownModel: IsKnownModel | undefined,
): ModelRefParts[] {
	const definition = splitModelRefThinking(
		launchMetadata.definitionModel?.trim(),
		launchMetadata.definitionThinking?.trim(),
		isKnownModel,
	);

	const definitionParts = modelRefParts(definition.model, definition.thinking);

	if (definitionParts) return [definitionParts];

	// The stored launch keeps the inherited parent model and thinking level as separate fields.
	const parentParts =
		launchMetadata.modelSource === "parent" ? modelRefParts(launchMetadata.model, launchMetadata.thinking) : undefined;

	return parentParts ? [parentParts] : [];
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
 * The model and thinking level the override starts from. Only a requested
 * model is parsed. A thinking-only override keeps the stored model as given:
 * re-reading the stored joined `modelRef` could name a different registered
 * model (`engine` at `high` versus a model whose ID is `engine:high`).
 * Throws when a thinking override has no persisted model to attach to.
 */
function requestedModelParts(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
	isKnownModel: IsKnownModel | undefined,
) {
	const thinking = orDefault(requestedThinking, launchMetadata.thinking);

	if (requestedModel) return splitModelRefThinking(requestedModel, thinking, isKnownModel);

	if (!launchMetadata.model) throw new Error("Cannot apply thinking override without a persisted model.");

	return { model: launchMetadata.model, thinking, explicitThinking: false };
}

/** Resolve the requested model/thinking against the registry and the stored allowlist. */
function resolveOverrideModel(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
	modelRegistry: ModelRegistryLike | undefined,
): ResumeOverrideModel {
	const isKnownModel = registeredModelCheck(modelRegistry);
	const requested = requestedModelParts(launchMetadata, requestedModel, requestedThinking, isKnownModel);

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
		modelRefParts(effectiveModel, effectiveThinking),
		launchMetadata.allowedModels,
		launchMetadata.name,
		implicitAllowedModels(launchMetadata, isKnownModel),
		isKnownModel,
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
	const merged: StoredSubagentLaunchMetadata = {
		...launchMetadata,
		...laterMetadata,
		// A child can append metadata to its own session. Keep grant authority
		// anchored to the first launch entry while allowing later entries to
		// carry legitimate invocation changes such as model and thinking.
		spawnBudget: launchMetadata.spawnBudget,
		spawnableAgents: launchMetadata.spawnableAgents,
		denyTools: launchMetadata.denyTools,
		messageTo: launchMetadata.messageTo,
		messageFrom: launchMetadata.messageFrom,
	};

	const worktree = anchoredWorktree(launchMetadata.worktree, laterMetadata.worktree);

	if (worktree) merged.worktree = worktree;
	else delete merged.worktree;

	return merged;
}

/**
 * Where a worktree child runs and what it hands back to is anchored to the
 * first launch entry, like the grants: a later entry cannot move the child
 * into another folder or onto another branch. Only the launch snapshot moves,
 * when a resume took a new one for a child whose branch was deleted
 * and had never handed back changes; resume reads the snapshot from the record, not from here.
 */
function anchoredWorktree(
	first: StoredSubagentLaunchMetadata["worktree"],
	later: StoredSubagentLaunchMetadata["worktree"],
): StoredSubagentLaunchMetadata["worktree"] {
	if (!first || !later) return first;

	return { ...first, snapshotCommit: later.snapshotCommit };
}
