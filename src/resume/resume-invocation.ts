import {
	assertModelAllowed,
	type IsKnownModel,
	modelRefParts,
	registeredModelCheck,
	splitModelRefThinking,
} from "../agents/model-refs.ts";
import { parseEnvString } from "../launch/process/env.ts";
import type { ModelRegistryLike } from "../launch/child-launch-plan.ts";
import { normalizeModelRef, resolveAvailableModelRef } from "../launch/prep.ts";
import { herdrPlacementSetting, resolveHerdrPlacementPolicy } from "../mux.ts";
import type { StoredSubagentLaunchMetadata } from "../session/session-files.ts";

export function resolveResumeHerdrPlacementPolicy(
	launchMetadata: StoredSubagentLaunchMetadata | undefined,
	parentPolicy: string | undefined,
) {
	const agentPolicy = herdrPlacementSetting(parseEnvString(launchMetadata?.env));

	if (agentPolicy !== undefined) return resolveHerdrPlacementPolicy(agentPolicy);

	if (parentPolicy !== undefined) return resolveHerdrPlacementPolicy(parentPolicy);

	return launchMetadata?.herdrPlacementPolicy;
}

function deniedModelOverride(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
) {
	const deniedOverride: StoredSubagentLaunchMetadata = { ...launchMetadata };

	if (requestedModel) deniedOverride.ignoredModelOverride = requestedModel;

	if (requestedThinking) deniedOverride.ignoredThinkingOverride = requestedThinking;

	return deniedOverride;
}

function implicitAllowedModels(launchMetadata: StoredSubagentLaunchMetadata, isKnownModel: IsKnownModel | undefined) {
	const definition = splitModelRefThinking(
		launchMetadata.definitionModel?.trim(),
		launchMetadata.definitionThinking?.trim(),
		isKnownModel,
	);

	const definitionParts = modelRefParts(definition.model, definition.thinking);

	if (definitionParts) return [definitionParts];

	const parentParts =
		launchMetadata.modelSource === "parent" ? modelRefParts(launchMetadata.model, launchMetadata.thinking) : undefined;

	return parentParts ? [parentParts] : [];
}

function orDefault<T>(value: T | undefined, fallback: T | undefined) {
	return value ?? fallback;
}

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

function resolveOverrideModel(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
	modelRegistry: ModelRegistryLike | undefined,
) {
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

function overriddenMetadata(
	launchMetadata: StoredSubagentLaunchMetadata,
	requestedModel: string | undefined,
	requestedThinking: string | undefined,
	models: {
		effectiveModel: string | undefined;
		effectiveThinking: string | undefined;
		effectiveModelRef: string | undefined;
	},
) {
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
) {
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
) {
	const merged: StoredSubagentLaunchMetadata = {
		...launchMetadata,
		...laterMetadata,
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

function anchoredWorktree(
	first: StoredSubagentLaunchMetadata["worktree"],
	later: StoredSubagentLaunchMetadata["worktree"],
) {
	if (!first || !later) return first;

	return { ...first, snapshotCommit: later.snapshotCommit } satisfies StoredSubagentLaunchMetadata["worktree"];
}
