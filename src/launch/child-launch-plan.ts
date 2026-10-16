import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AgentDefaults } from "../agents/definitions.ts";
import { assertModelAllowed, splitModelRef } from "../agents/model-refs.ts";
import { buildSubagentSessionTitle } from "../agents/titles.ts";
import { generateSubagentSessionFile, type ResumeMode } from "../session/session-files.ts";
import { addToolModeDeniedNames, resolveDenyTools } from "../tools/policy.ts";
import type { SubagentParamsInput } from "../types.ts";
import { addImpliedBuiltinExtensions } from "./builtin-extensions.ts";
import { resolveConfiguredExtensionSources } from "./extensions.ts";
import { resolveSubagentExtensions, resolveSubagentNoSession } from "./policy.ts";
import { type ResolvedSubagentRuntimePaths, resolveSubagentRuntimePaths } from "./runtime-paths.ts";
import { buildSkillLaunchPlan, type SkillLaunchPlan } from "./skills.ts";

export interface ModelRegistryLike {
	getAvailable(): Array<{
		provider: string;
		id: string;
		reasoning?: boolean;
		thinkingLevelMap?: Record<string, string | null | undefined>;
	}>;
}

interface ChildCapabilityPlan {
	tools?: string;
	skills?: string;
	injectSkills?: string;
	extensions?: string[];
	denySet: Set<string>;
	skillLaunchPlan: SkillLaunchPlan;
}

export interface ChildLaunchPlan {
	agentDefs: AgentDefaults | null;
	effectiveModel?: string;
	effectiveThinking?: string;
	effectiveModelRef?: string;
	runtimePaths: ResolvedSubagentRuntimePaths;
	subagentSessionFile: string;
	sessionTitle?: string;
	capability: ChildCapabilityPlan;
}

export interface ChildLaunchPlanOptions {
	params: SubagentParamsInput;
	agentDefs: AgentDefaults | null;
	parentCwd: string;
	parentSessionDir: string;
	modelRegistry?: ModelRegistryLike;
	parentModelRef?: string;
	parentThinking?: string;
	mode?: ResumeMode;
	/** Test seam: the Pi version that gates implied built-in extensions. Defaults to the running Pi's version. */
	piVersion?: string;
}

interface SplitModelRefThinking {
	model: string | undefined;
	thinking: string | undefined;
	explicitThinking: boolean;
}

function splitModelRefThinking(model: string | undefined, fallbackThinking: string | undefined): SplitModelRefThinking {
	if (!model) return { model, thinking: fallbackThinking, explicitThinking: false };
	const split = splitModelRef(model);

	return split.thinking === undefined
		? { model, thinking: fallbackThinking, explicitThinking: false }
		: { model: split.model, thinking: split.thinking, explicitThinking: true };
}

export interface NormalizedModelRef {
	effectiveModel: string | undefined;
	effectiveThinking: string | undefined;
	effectiveModelRef: string | undefined;
}

/**
 * Normalize model and thinking into a safe model ref.
 *
 * Handles two edge cases:
 * 1. When the model string already carries a `:thinking` suffix and an
 *    explicit thinking level is also set, strip the embedded suffix.
 * 2. When no model is available at all, suppress both thinking and modelRef.
 */
export function normalizeModelRef(model: string | undefined, thinking: string | undefined): NormalizedModelRef {
	if (!model) {
		return {
			effectiveModel: undefined,
			effectiveThinking: undefined,
			effectiveModelRef: undefined,
		};
	}

	let baseModel = model;

	if (thinking) baseModel = splitModelRef(model).model;
	const ref = thinking ? `${baseModel}:${thinking}` : baseModel;

	return {
		effectiveModel: baseModel,
		effectiveThinking: thinking,
		effectiveModelRef: ref,
	};
}

export interface ResolvedModelRef {
	model: string | undefined;
	thinking: string | undefined;
}

type AvailableModels = ReturnType<ModelRegistryLike["getAvailable"]>;

/**
 * Resolve a bare id (no provider) through the registry. A single match wins;
 * several matches resolve through the parent's own provider or fail closed.
 */
function resolveBareModelId(id: string, available: AvailableModels, parentProvider: string | undefined): string {
	const matches = available.filter((candidate) => candidate.id === id);

	if (matches.length === 1) return `${matches[0].provider}/${id}`;

	if (matches.length > 1) {
		if (parentProvider) {
			const parentProviderMatch = matches.find((candidate) => candidate.provider === parentProvider);

			if (parentProviderMatch) return `${parentProviderMatch.provider}/${id}`;
		}

		throw new Error(`Ambiguous model override '${id}'. Use provider/model.`);
	}

	throw new Error(`Unknown model override '${id}'.`);
}

/** Validate an already provider-qualified ref against the registry; the ref passes through unchanged. */
function resolveQualifiedModelRef(model: string, available: AvailableModels): string {
	const slash = model.indexOf("/");
	const provider = model.slice(0, slash);
	const id = model.slice(slash + 1);
	const match = available.find((candidate) => candidate.provider === provider && candidate.id === id);

	if (!match) throw new Error(`Unknown model override '${model}'.`);

	return model;
}

/** Drop an inherited thinking level the resolved model does not support; explicit overrides must be valid. */
function resolveSupportedThinking(
	resolved: string,
	thinking: string | undefined,
	explicitThinking: boolean,
	available: AvailableModels,
): ResolvedModelRef {
	if (!thinking) return { model: resolved, thinking };

	const match = available.find((candidate) => `${candidate.provider}/${candidate.id}` === resolved);

	if (!match) return { model: resolved, thinking };

	const registryModel = { ...match, reasoning: match.reasoning !== false };
	// SAFETY: getSupportedThinkingLevels reads only `reasoning` and `thinkingLevelMap`, and a registry entry carries both; no other Model field is accessed.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK requires a full Model for a function that reads two fields of it.
	const sdkModel = registryModel as Parameters<typeof getSupportedThinkingLevels>[0];
	const supported: string[] = getSupportedThinkingLevels(sdkModel);

	if (supported.includes(thinking)) return { model: resolved, thinking };

	if (!explicitThinking) return { model: resolved, thinking: undefined };

	throw new Error(
		`Model '${resolved}' does not support thinking level '${thinking}'. ` +
			`Supported levels: ${supported.join(", ")}.`,
	);
}

export function resolveAvailableModelRef(
	model: string | undefined,
	thinking: string | undefined,
	explicitThinking: boolean,
	modelRegistry: ModelRegistryLike | undefined,
	parentModelRef?: string,
): ResolvedModelRef {
	if (!model || !modelRegistry) return { model, thinking };
	const available = modelRegistry.getAvailable();

	if (available.length === 0) return { model, thinking };

	const [parentProvider] = parentModelRef?.split("/") ?? [];

	const resolved = model.includes("/")
		? resolveQualifiedModelRef(model, available)
		: resolveBareModelId(model, available, parentProvider);

	return resolveSupportedThinking(resolved, thinking, explicitThinking, available);
}

export async function buildChildLaunchPlan(options: ChildLaunchPlanOptions): Promise<ChildLaunchPlan> {
	const { params, agentDefs, parentCwd, parentSessionDir } = options;
	const hasAllowedModels = !!agentDefs?.allowedModels?.trim();

	const resolveRef = (
		model: string | undefined,
		fallbackThinking: string | undefined,
		opts: { resolveAlways: boolean; explicitThinking: boolean },
	): {
		effectiveModel?: string;
		effectiveThinking?: string;
		effectiveModelRef?: string;
	} => {
		const split = splitModelRefThinking(model, fallbackThinking);
		const explicit = split.explicitThinking || opts.explicitThinking;
		// Resolve a bare id (no provider) through the registry only when this is a
		// launch override or when this agent opts into allowed-models; otherwise
		// pass it through untouched so agents without the feature keep Pi's native
		// model resolution.
		const shouldResolve = !!split.model && (opts.resolveAlways || (hasAllowedModels && !split.model.includes("/")));

		const available = shouldResolve
			? resolveAvailableModelRef(split.model, split.thinking, explicit, options.modelRegistry, options.parentModelRef)
			: split;

		return normalizeModelRef(available.model, available.thinking);
	};

	const requestedModel = params.model ?? agentDefs?.model ?? options.parentModelRef;

	const { effectiveModel, effectiveThinking, effectiveModelRef } = resolveRef(
		requestedModel,
		params.thinking ?? agentDefs?.thinking ?? options.parentThinking,
		{
			resolveAlways: params.model != null,
			explicitThinking: params.thinking != null,
		},
	);

	if (hasAllowedModels) {
		const defaultModelRef = resolveRef(
			agentDefs?.model ?? options.parentModelRef,
			agentDefs?.thinking ?? options.parentThinking,
			{ resolveAlways: false, explicitThinking: false },
		).effectiveModelRef;

		assertModelAllowed(
			effectiveModelRef,
			agentDefs?.allowedModels,
			params.agent,
			defaultModelRef ? [defaultModelRef] : [],
		);
	}

	const runtimePaths = resolveSubagentRuntimePaths(params, agentDefs, parentCwd, parentSessionDir);

	const subagentSessionFile = generateSubagentSessionFile(
		resolveSubagentNoSession(agentDefs) ? join(tmpdir(), "pi-subagents", "sessions") : runtimePaths.sessionDir,
	);

	const tools = params.tools ?? agentDefs?.tools;
	const skills = params.skills ?? agentDefs?.skills;
	const injectSkills = agentDefs?.injectSkills;
	const extensionSources = resolveSubagentExtensions(agentDefs);

	const configuredExtensions = resolveConfiguredExtensionSources(extensionSources, {
		cwd: runtimePaths.effectiveCwd ?? parentCwd,
		agentDir: runtimePaths.effectiveAgentConfigDir,
		agentDefs,
		mode: options.mode ?? "background",
	});

	const denySet = addToolModeDeniedNames(resolveDenyTools(agentDefs), tools);

	// Expand once, here: the launch metadata, session entry, env var, resume and
	// timeout wrap-up all replay this list and never derive it again.
	const extensions = addImpliedBuiltinExtensions(configuredExtensions, tools, denySet, options.piVersion);

	const skillLaunchPlan = await buildSkillLaunchPlan(
		skills,
		injectSkills,
		runtimePaths.effectiveCwd ?? parentCwd,
		runtimePaths.effectiveAgentConfigDir,
		extensions,
	);

	return {
		agentDefs,
		effectiveModel,
		effectiveThinking,
		effectiveModelRef,
		runtimePaths,
		subagentSessionFile,
		sessionTitle: buildSubagentSessionTitle(params),
		capability: {
			tools,
			skills,
			injectSkills,
			extensions,
			denySet,
			skillLaunchPlan,
		},
	};
}
