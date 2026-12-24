import { tmpdir } from "node:os";
import { join } from "node:path";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import type { AgentDefaults } from "../agents/definitions.ts";
import {
	assertModelAllowed,
	modelRefParts,
	registeredModelCheck,
	splitModelRefThinking,
} from "../agents/model-refs.ts";
import { buildSubagentSessionTitle } from "../agents/titles.ts";
import { generateSubagentSessionFile, type ResumeMode } from "../session/session-files.ts";
import { addToolModeDeniedNames, resolveDenyTools } from "../tools/policy.ts";
import type { SubagentParamsInput } from "../types.ts";
import { addImpliedBuiltinExtensions } from "./builtin-extensions.ts";
import { childTrustsProject } from "./process/child-project-trust.ts";
import { resolveConfiguredExtensionSources } from "./extensions.ts";
import { resolveSubagentExtensions, resolveSubagentNoSession } from "./policy.ts";
import { type ResolvedSubagentRuntimePaths, resolveSubagentRuntimePaths } from "./process/runtime-paths.ts";
import { buildSkillLaunchPlan, type SkillLaunchPlan } from "./skills/skills.ts";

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

interface ChildLaunchPlan {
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
	piVersion?: string;
}

interface NormalizedModelRef {
	effectiveModel: string | undefined;
	effectiveThinking: string | undefined;
	effectiveModelRef: string | undefined;
}

export function normalizeModelRef(model: string | undefined, thinking: string | undefined) {
	if (!model) {
		return {
			effectiveModel: undefined,
			effectiveThinking: undefined,
			effectiveModelRef: undefined,
		} satisfies NormalizedModelRef;
	}

	const ref = thinking ? `${model}:${thinking}` : model;

	return {
		effectiveModel: model,
		effectiveThinking: thinking,
		effectiveModelRef: ref,
	} satisfies NormalizedModelRef;
}

interface ResolvedModelRef {
	model: string | undefined;
	thinking: string | undefined;
}

type AvailableModels = ReturnType<ModelRegistryLike["getAvailable"]>;

function resolveBareModelId(id: string, available: AvailableModels, parentProvider: string | undefined) {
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

function resolveQualifiedModelRef(model: string, available: AvailableModels) {
	const slash = model.indexOf("/");
	const provider = model.slice(0, slash);
	const id = model.slice(slash + 1);
	const match = available.find((candidate) => candidate.provider === provider && candidate.id === id);

	if (!match) throw new Error(`Unknown model override '${model}'.`);

	return model;
}

function resolveSupportedThinking(
	resolved: string,
	thinking: string | undefined,
	explicitThinking: boolean,
	available: AvailableModels,
) {
	if (!thinking) return { model: resolved, thinking } satisfies ResolvedModelRef;

	const match = available.find((candidate) => `${candidate.provider}/${candidate.id}` === resolved);

	if (!match) return { model: resolved, thinking } satisfies ResolvedModelRef;

	const registryModel = { ...match, reasoning: match.reasoning !== false };
	// WARNING: SAFETY: getSupportedThinkingLevels reads only `reasoning` and `thinkingLevelMap`, and a registry entry carries both; no other Model field is accessed.
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the SDK requires a full Model for a function that reads two fields of it.
	const sdkModel = registryModel as Parameters<typeof getSupportedThinkingLevels>[0];
	const supported: string[] = getSupportedThinkingLevels(sdkModel);

	if (supported.includes(thinking)) return { model: resolved, thinking } satisfies ResolvedModelRef;

	if (!explicitThinking) return { model: resolved, thinking: undefined } satisfies ResolvedModelRef;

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
) {
	if (!model || !modelRegistry) return { model, thinking } satisfies ResolvedModelRef;
	const available = modelRegistry.getAvailable();

	if (available.length === 0) return { model, thinking } satisfies ResolvedModelRef;

	const [parentProvider] = parentModelRef?.split("/") ?? [];

	const resolved = model.includes("/")
		? resolveQualifiedModelRef(model, available)
		: resolveBareModelId(model, available, parentProvider);

	return resolveSupportedThinking(resolved, thinking, explicitThinking, available);
}

export async function buildChildLaunchPlan(options: ChildLaunchPlanOptions) {
	const { params, agentDefs, parentCwd, parentSessionDir } = options;
	const hasAllowedModels = !!agentDefs?.allowedModels?.trim();
	const isKnownModel = registeredModelCheck(options.modelRegistry);

	const resolveRef = (
		model: string | undefined,
		fallbackThinking: string | undefined,
		opts: { resolveAlways: boolean; explicitThinking: boolean },
	) => {
		const split = splitModelRefThinking(model, fallbackThinking, isKnownModel);
		const explicit = split.explicitThinking || opts.explicitThinking;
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
		const defaultModel = resolveRef(
			agentDefs?.model ?? options.parentModelRef,
			agentDefs?.thinking ?? options.parentThinking,
			{ resolveAlways: false, explicitThinking: false },
		);

		const defaultParts = modelRefParts(defaultModel.effectiveModel, defaultModel.effectiveThinking);

		assertModelAllowed(
			modelRefParts(effectiveModel, effectiveThinking),
			agentDefs?.allowedModels,
			params.agent,
			defaultParts ? [defaultParts] : [],
			isKnownModel,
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
	const mode = options.mode ?? "background";

	const configuredExtensions = resolveConfiguredExtensionSources(extensionSources, {
		cwd: runtimePaths.effectiveCwd ?? parentCwd,
		agentDir: runtimePaths.effectiveAgentConfigDir,
		agentDefs,
		mode,
	});

	const denySet = addToolModeDeniedNames(resolveDenyTools(agentDefs), tools);

	const extensions = addImpliedBuiltinExtensions(configuredExtensions, tools, denySet, options.piVersion);

	const skillLaunchPlan = await buildSkillLaunchPlan(
		skills,
		injectSkills,
		runtimePaths.effectiveCwd ?? parentCwd,
		runtimePaths.effectiveAgentConfigDir,
		extensions,
		childTrustsProject(agentDefs, mode),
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
	} satisfies ChildLaunchPlan;
}
