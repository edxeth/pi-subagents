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
import {
	generateSubagentSessionFile,
	type PersistedSubagentLaunchMetadata,
	type ResumeMode,
} from "../session/session-files.ts";
import { addToolModeDeniedNames, resolveDenyTools } from "../tools/policy.ts";
import type { SubagentParamsInput } from "../types.ts";
import { addImpliedBuiltinExtensions } from "./builtin-extensions.ts";
import { childTrustsProject } from "./process/child-project-trust.ts";
import { resolveConfiguredExtensionSources, resolveSubagentExtensions } from "./extensions.ts";
import { resolveSubagentNoSession } from "./policy.ts";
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

export interface ChildLaunchPlan {
	agentDefs: AgentDefaults | null;
	effectiveModel?: string;
	effectiveThinking?: string;
	effectiveModelRef?: string;
	modelSource?: ModelSource;
	projectTrusted: boolean;
	runtimePaths: ResolvedSubagentRuntimePaths;
	subagentSessionFile: string;
	sessionTitle?: string;
	effectiveTools?: string;
	effectiveSkills?: string;
	effectiveInjectSkills?: string;
	effectiveExtensions?: string[];
	denySet: Set<string>;
	skillLaunchPlan: SkillLaunchPlan;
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
}

type ModelSource = PersistedSubagentLaunchMetadata["modelSource"];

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

function resolveModelSource(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
	effectiveModel: string | undefined,
) {
	if (params.model || params.thinking) return "launch-override";

	if (agentDefs?.model) return "agent";

	return effectiveModel ? "parent" : undefined;
}

function resolveLaunchModel(options: ChildLaunchPlanOptions) {
	const { params, agentDefs, modelRegistry, parentModelRef } = options;
	const hasAllowedModels = !!agentDefs?.allowedModels?.trim();
	const isKnownModel = registeredModelCheck(modelRegistry);

	const resolveRef = (
		model: string | undefined,
		fallbackThinking: string | undefined,
		opts: { resolveAlways: boolean; explicitThinking: boolean },
	) => {
		const split = splitModelRefThinking(model, fallbackThinking, isKnownModel);
		const explicit = split.explicitThinking || opts.explicitThinking;
		const shouldResolve = !!split.model && (opts.resolveAlways || (hasAllowedModels && !split.model.includes("/")));

		const available = shouldResolve
			? resolveAvailableModelRef(split.model, split.thinking, explicit, modelRegistry, parentModelRef)
			: split;

		return normalizeModelRef(available.model, available.thinking);
	};

	const defaultModel = agentDefs?.model ?? parentModelRef;
	const defaultThinking = agentDefs?.thinking ?? options.parentThinking;

	const launched = resolveRef(params.model ?? defaultModel, params.thinking ?? defaultThinking, {
		resolveAlways: params.model != null,
		explicitThinking: params.thinking != null,
	});

	if (hasAllowedModels) {
		const fallback = resolveRef(defaultModel, defaultThinking, { resolveAlways: false, explicitThinking: false });
		const fallbackParts = modelRefParts(fallback.effectiveModel, fallback.effectiveThinking);

		assertModelAllowed(
			modelRefParts(launched.effectiveModel, launched.effectiveThinking),
			agentDefs?.allowedModels,
			params.agent,
			fallbackParts ? [fallbackParts] : [],
			isKnownModel,
		);
	}

	const modelSource: ModelSource = resolveModelSource(params, agentDefs, launched.effectiveModel);

	return { ...launched, modelSource };
}

export async function buildChildLaunchPlan(options: ChildLaunchPlanOptions) {
	const { params, agentDefs, parentCwd, parentSessionDir } = options;
	const model = resolveLaunchModel(options);
	const projectTrusted = childTrustsProject(agentDefs, options.mode ?? "background");
	const runtimePaths = resolveSubagentRuntimePaths(params, agentDefs, parentCwd, parentSessionDir);
	const { targetCwdForSession: cwd, effectiveAgentConfigDir: agentDir } = runtimePaths;

	const subagentSessionFile =
		params.sessionFile ??
		generateSubagentSessionFile(
			resolveSubagentNoSession(agentDefs) ? join(tmpdir(), "pi-subagents", "sessions") : runtimePaths.sessionDir,
		);

	const effectiveTools = params.tools ?? agentDefs?.tools;
	const effectiveSkills = params.skills ?? agentDefs?.skills;
	const effectiveInjectSkills = agentDefs?.injectSkills;
	const denySet = addToolModeDeniedNames(resolveDenyTools(agentDefs), effectiveTools);

	const effectiveExtensions = addImpliedBuiltinExtensions(
		resolveConfiguredExtensionSources(resolveSubagentExtensions(agentDefs), { cwd, agentDir, projectTrusted }),
		effectiveTools,
		denySet,
	);

	const skillLaunchPlan = await buildSkillLaunchPlan(
		effectiveSkills,
		effectiveInjectSkills,
		cwd,
		agentDir,
		effectiveExtensions,
		projectTrusted,
	);

	return {
		agentDefs,
		...model,
		projectTrusted,
		runtimePaths,
		subagentSessionFile,
		sessionTitle: buildSubagentSessionTitle(params),
		effectiveTools,
		effectiveSkills,
		effectiveInjectSkills,
		effectiveExtensions,
		denySet,
		skillLaunchPlan,
	} satisfies ChildLaunchPlan;
}
