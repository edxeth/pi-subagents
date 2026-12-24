import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentDefaults } from "../agents/definitions.ts";
import { getAgentConfigDir, loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../agents/definitions.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import {
	buildIdentityBlock,
	type StoredSubagentLaunchMetadata,
	type ResumeMode,
	type SubagentSessionMode,
} from "../session/session-files.ts";
import { childHelperGetsExecCommand, getSubagentToolLaunchArgs } from "../tools/policy.ts";
import { SPAWNING_TOOL_NAMES } from "../tools/tool-names.ts";
import {
	type ChildLaunchFacts,
	childLaunchEnv,
	INHERITED,
	parseSpawnEnv,
	withoutSpawnVariables,
} from "./child-launch-env.ts";
import { launcherFacts } from "./launcher-facts.ts";
import { resolveSpawnPolicy, type SpawnPolicyResult } from "./spawn-policy.ts";
import type { RunningSubagent, SubagentParamsInput } from "../types.ts";
import { assertStoredPolicyValid } from "../session/launch-metadata-reader.ts";
import { buildAppendSystemInheritancePlan } from "./append-system.ts";
import { buildChildLaunchPlan, type ModelRegistryLike } from "./child-launch-plan.ts";
import {
	getFlagsLaunchArgs,
	getPersistedApprovalLaunchArgs,
	persistedChildTrustsProject,
} from "./process/child-project-trust.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { parseEnvString } from "./process/env.ts";
import { getLaunchEnvCollisions } from "./launch-overrides.ts";
import { openParentInbox } from "../messaging/parent-inbox.ts";
import { openTreeDirectory } from "../messaging/tree/tree-identity.ts";
import { removeEphemeralSession } from "../session/ephemeral-session.ts";
import { newRunUsageFile } from "../session/run-usage.ts";
import { completeMessageRules, launchMessageRules } from "../messaging/message-rules.ts";
import { resolveSubagentNoSession, shouldPersistNoSessionForTimeoutWrapUp } from "./policy.ts";
import {
	persistedUserAgentConfigDir,
	type ResolvedSubagentRuntimePaths,
	resolveSubagentCwd,
} from "./process/runtime-paths.ts";
import {
	buildSkillLaunchPlan,
	buildSourceSkillLaunchArgs,
	formatInjectedSkills,
	type SkillLaunchPlan,
} from "./skills/skills.ts";

export { normalizeModelRef, resolveAvailableModelRef } from "./child-launch-plan.ts";

export {
	childTrustsProject,
	getApprovalLaunchArgs,
	getFlagsLaunchArgs,
	getPersistedApprovalLaunchArgs,
} from "./process/child-project-trust.ts";

export interface SubagentLaunchContext {
	sessionManager: {
		getSessionFile(): string | null | undefined;
		getSessionId(): string;
		getSessionName?(): string | undefined;
		getLeafId?(): string | null;
	};
	cwd: string;
	isProjectTrusted?: () => boolean;
	modelRegistry?: ModelRegistryLike;

	launchToolCallId?: string;
	autoExit?: boolean;
	parentModelRef?: string;
	parentThinking?: string;
}

export interface PreparedSubagentLaunch {
	agentDefs: AgentDefaults | null;
	effectiveModel?: string;
	effectiveThinking?: string;
	effectiveModelRef?: string;
	effectiveTools?: string;
	effectiveSkills?: string;
	effectiveInjectSkills?: string;
	skillLaunchPlan: SkillLaunchPlan;
	sessionFile: string | null;
	runtimePaths: ResolvedSubagentRuntimePaths;
	subagentSessionFile: string;
	sessionTitle?: string;
	denySet: Set<string>;
	effectiveExtensions?: string[];
	identity: string;
	identityInSystemPrompt: boolean;
	agentAutoExit?: boolean;
	spawnPolicy?: SpawnPolicyResult;
}

function loadAgentDefaults(agentName: string, cwdHint: string | null | undefined, ctx: SubagentLaunchContext) {
	return loadAgentDefaultsFromDefinitions(agentName, cwdHint, ctx.cwd, resolveSubagentCwd, trustedAgentProjectCwd(ctx));
}

function resolvePreparedSpawnPolicy(params: SubagentParamsInput, agentDefs: AgentDefaults | null) {
	const callerEnv = parseSpawnEnv();

	return resolveSpawnPolicy({
		callerAgent: callerEnv.callerAgent,
		targetAgent: params.agent,
		callerBudget: callerEnv.callerBudget,
		callerSpawnable: callerEnv.callerSpawnable,
		targetSpawning: agentDefs?.spawning ?? false,
		targetSpawnDepth: agentDefs?.spawnDepth,
		targetSpawnWidth: agentDefs?.spawnWidth,
		targetVisibleTo: agentDefs?.visibleTo ?? ["all"],
		envDepthCeiling: callerEnv.envDepthCeiling,
		envWidthCeiling: callerEnv.envWidthCeiling,
	});
}

export async function prepareSubagentLaunch(
	params: SubagentParamsInput,
	ctx: SubagentLaunchContext,
	mode: ResumeMode = "background",
) {
	const agentDefs = params.agent ? loadAgentDefaults(params.agent, params.cwd, ctx) : null;
	const spawnPolicy = resolvePreparedSpawnPolicy(params, agentDefs);
	const agentAutoExit = agentDefs?.autoExit;

	if (ctx.autoExit !== undefined && agentDefs) {
		agentDefs.autoExit = ctx.autoExit;
	}

	const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
	const parentSessionDir = sessionFile !== null ? dirname(sessionFile) : join(tmpdir(), "pi-subagents", "parentless");

	const childLaunchPlan = await buildChildLaunchPlan({
		params,
		agentDefs,
		parentCwd: ctx.cwd,
		parentSessionDir,
		modelRegistry: ctx.modelRegistry,
		parentModelRef: ctx.parentModelRef,
		parentThinking: ctx.parentThinking,
		mode,
	});

	const { effectiveModel, effectiveThinking, effectiveModelRef, runtimePaths, subagentSessionFile, sessionTitle } =
		childLaunchPlan;

	const {
		tools: effectiveTools,
		skills: effectiveSkills,
		injectSkills: effectiveInjectSkills,
		denySet,
		extensions: effectiveExtensions,
		skillLaunchPlan,
	} = childLaunchPlan.capability;

	const identity = buildIdentityBlock(agentDefs, params.systemPrompt);
	const identityInSystemPrompt = !!(agentDefs?.systemPromptMode && identity);

	return {
		agentDefs,
		effectiveModel,
		effectiveThinking,
		effectiveModelRef,
		effectiveTools,
		effectiveSkills,
		effectiveInjectSkills,
		skillLaunchPlan,
		sessionFile,
		runtimePaths,
		subagentSessionFile: params.sessionFile ?? subagentSessionFile,
		sessionTitle,
		denySet,
		effectiveExtensions,
		identity,
		identityInSystemPrompt,
		agentAutoExit,
		spawnPolicy,
	} satisfies PreparedSubagentLaunch;
}

function modelLaunchArgs(model: string | undefined, thinking: string | undefined) {
	if (!model) return [];

	return thinking ? ["--model", model, "--thinking", thinking] : ["--model", model];
}

export function getPreparedModelArgs(prepared: PreparedSubagentLaunch) {
	return modelLaunchArgs(prepared.effectiveModel, prepared.effectiveThinking);
}

export function isPreparedChildSpawningAllowed(prepared: Pick<PreparedSubagentLaunch, "spawnPolicy">) {
	return (prepared.spawnPolicy?.childBudget ?? null) !== null;
}

export function getPreparedSkillList(_prepared: PreparedSubagentLaunch) {
	return [];
}

export function getPreparedSkillInjection(prepared: PreparedSubagentLaunch) {
	return formatInjectedSkills(
		prepared.skillLaunchPlan.injectSkills,
		prepared.runtimePaths.effectiveCwd ?? process.cwd(),
		prepared.skillLaunchPlan.betterSkillsActive,
	);
}

export function getPreparedSkillLaunchArgs(prepared: PreparedSubagentLaunch) {
	return prepared.skillLaunchPlan.launchArgs;
}

export function getSubagentsExtensionPath() {
	return join(dirname(dirname(fileURLToPath(import.meta.url))), "index.ts");
}

function includesSubagentsExtension(extensionSpecs: string[]) {
	return extensionSpecs.some((spec) => {
		const source = spec.trim();

		if (!source.startsWith("npm:")) return /(^|[/@:])pi-subagents(\b|[/@])/.test(source);

		const target = source.slice(source.lastIndexOf("npm:") + "npm:".length).trim();

		return /^pi-subagents(?:@|$)/.test(target);
	});
}

export function getExtensionLaunchArgs(
	extensionSpecs: string[] | undefined,
	mandatoryExtensionPath: string,
	spawningAllowed = false,
) {
	const args: string[] = [];

	if (extensionSpecs !== undefined) args.push("--no-extensions");
	args.push("-e", mandatoryExtensionPath);

	for (const extension of extensionSpecs ?? []) args.push("-e", extension);

	if (spawningAllowed && extensionSpecs !== undefined && !includesSubagentsExtension(extensionSpecs)) {
		args.push("-e", getSubagentsExtensionPath());
	}

	return args;
}

export function getPreparedExtensionLaunchArgs(prepared: PreparedSubagentLaunch, mandatoryExtensionPath: string) {
	return getExtensionLaunchArgs(
		prepared.effectiveExtensions,
		mandatoryExtensionPath,
		isPreparedChildSpawningAllowed(prepared),
	);
}

export function getPreparedSessionLaunchArgs(
	prepared: Pick<PreparedSubagentLaunch, "agentDefs" | "subagentSessionFile" | "sessionTitle">,
) {
	const useInMemorySession =
		resolveSubagentNoSession(prepared.agentDefs) && !shouldPersistNoSessionForTimeoutWrapUp(prepared.agentDefs);

	const args = useInMemorySession
		? ["--session", prepared.subagentSessionFile, "--no-session"]
		: ["--session", prepared.subagentSessionFile];

	if (prepared.sessionTitle) args.push("--name", prepared.sessionTitle);

	return args;
}

export function getPersistedPromptLaunchArgs(metadata: StoredSubagentLaunchMetadata | undefined) {
	return buildAppendSystemInheritancePlan({
		agentDir: persistedUserAgentConfigDir(metadata) ?? getAgentConfigDir(),
		inheritAppendSystem: metadata?.inheritAppendSystem === true,
		systemPromptMode: metadata?.systemPromptMode,
		systemPrompt: metadata?.systemPrompt,
		boundarySystemPrompt: metadata?.boundarySystemPrompt ? CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT : undefined,
	}).promptArgs;
}

export async function getPersistedSessionParityArgs(
	metadata: StoredSubagentLaunchMetadata | undefined,
	modeOverride?: ResumeMode,
	spawningAllowed = false,
) {
	const args: string[] = [];

	if (!metadata) return args;
	assertStoredPolicyValid(metadata);

	args.push(...modelLaunchArgs(metadata.model, metadata.thinking));

	if (metadata.noContextFiles) args.push("--no-context-files");
	args.push(...getSubagentToolLaunchArgs(metadata.tools, new Set(metadata.denyTools), spawningAllowed));
	args.push(...(await getPersistedSkillLaunchArgs(metadata, modeOverride ?? metadata.mode)));
	args.push(...getPersistedApprovalLaunchArgs(metadata, modeOverride ?? metadata.mode));
	args.push(...getFlagsLaunchArgs(metadata.flags));

	return args;
}

async function getPersistedSkillLaunchArgs(metadata: StoredSubagentLaunchMetadata, mode: ResumeMode) {
	const sourceCwd = metadata.cwd ?? process.cwd();
	const agentDir = persistedUserAgentConfigDir(metadata) ?? getAgentConfigDir();
	const projectTrusted = persistedChildTrustsProject(metadata, mode);

	const plan = await buildSkillLaunchPlan(
		metadata.skills,
		undefined,
		sourceCwd,
		agentDir,
		metadata.extensions,
		projectTrusted,
	);

	if (!metadata.worktree) return plan.launchArgs;

	return buildSourceSkillLaunchArgs(plan, {
		cwd: sourceCwd,
		agentDir,
		extensionSpecs: metadata.extensions,
		projectTrusted,
	});
}

export function cleanupNoSessionSessionFile(running: Pick<RunningSubagent, "noSession" | "sessionFile">) {
	if (running.noSession) removeEphemeralSession(running.sessionFile);
}

export function getPreparedRoleBlock(prepared: PreparedSubagentLaunch) {
	return prepared.identity && !prepared.identityInSystemPrompt ? `\n\n${prepared.identity}` : "";
}

export function getPreparedDirectTask(prepared: PreparedSubagentLaunch, task: string) {
	return prepared.identity && !prepared.identityInSystemPrompt ? `${prepared.identity}\n\n${task}` : task;
}

export type FreshLaunchPlan = Pick<
	PreparedSubagentLaunch,
	| "agentDefs"
	| "denySet"
	| "effectiveExtensions"
	| "effectiveTools"
	| "sessionFile"
	| "spawnPolicy"
	| "subagentSessionFile"
> & {
	runtimePaths: Pick<ResolvedSubagentRuntimePaths, "localAgentConfigDir">;
	skillLaunchPlan: Pick<SkillLaunchPlan, "visibilitySpec">;
};

export interface FreshLaunchPlacement extends Pick<
	ChildLaunchFacts,
	"appendSystemPrompt" | "worktree" | "folderWorktree"
> {
	sessionMode: SubagentSessionMode;
	verifierAttempt: boolean;
}

function configuredLaunchEnv(agentDefs: AgentDefaults | null, launchEnv: Record<string, string> | undefined) {
	const agentEnv = withoutSpawnVariables(parseEnvString(agentDefs?.env));
	const overrides = withoutSpawnVariables(launchEnv ?? {});
	const collisions = getLaunchEnvCollisions(overrides, agentDefs?.env);

	if (collisions.length > 0) {
		console.warn(`[pi-subagents] launchEnv overrides frontmatter env: ${collisions.join(", ")}`);
	}

	return { ...agentEnv, ...overrides };
}

function freshDeniedTools(denySet: Set<string>, spawnPolicy: SpawnPolicyResult) {
	return spawnPolicy.childBudget === null ? new Set([...denySet, ...SPAWNING_TOOL_NAMES]) : denySet;
}

export function freshLaunchEnv(
	prepared: FreshLaunchPlan,
	params: SubagentParamsInput,
	placement: FreshLaunchPlacement,
) {
	const { agentDefs, sessionFile, subagentSessionFile } = prepared;
	const { sessionMode, verifierAttempt, appendSystemPrompt, worktree, folderWorktree } = placement;
	const configuredEnv = configuredLaunchEnv(agentDefs, params.launchEnv);
	const spawnPolicy = prepared.spawnPolicy ?? resolvePreparedSpawnPolicy(params, agentDefs);
	const parentInbox = openParentInbox(sessionFile);
	// WARNING: open the tree for a verifier attempt too: opening it is what makes the launching session a member.
	const treeDirectory = openTreeDirectory();

	return childLaunchEnv(configuredEnv, {
		...launcherFacts(),
		name: params.name,
		agent: params.agent,
		sessionFile: subagentSessionFile,
		parentSession: sessionMode !== "standalone" && sessionFile ? sessionFile : undefined,
		autoExit: agentDefs?.autoExit,
		noSession: resolveSubagentNoSession(agentDefs),
		parentInbox,
		treeDirectory: verifierAttempt ? undefined : treeDirectory,
		messageRules: completeMessageRules(launchMessageRules(agentDefs)),
		replyDeadline: agentDefs?.replyDeadline,
		timeout: agentDefs?.timeout,
		idleTimeout: agentDefs?.idleTimeout,
		timeoutWarnThreshold: agentDefs?.timeoutWarnThreshold,
		runStartedAt: INHERITED,
		wrapUp: INHERITED,
		contextWarnThreshold: agentDefs?.contextWarnThreshold,
		contextWarnStep: agentDefs?.contextWarnStep,
		spawnGrant: {
			budget: spawnPolicy.childBudget ?? 0,
			spawnable: spawnPolicy.spawnableAgents,
			width: spawnPolicy.effectiveWidth,
		},
		deniedTools: freshDeniedTools(prepared.denySet, spawnPolicy),
		execCommand: childHelperGetsExecCommand(
			prepared.effectiveTools,
			prepared.denySet,
			spawnPolicy.childBudget !== null,
		),
		extensions: prepared.effectiveExtensions ?? INHERITED,
		skillVisibility: prepared.skillLaunchPlan.visibilitySpec,
		appendSystemPrompt,
		runUsageFile: verifierAttempt ? "" : newRunUsageFile(subagentSessionFile),
		agentConfigDir: prepared.runtimePaths.localAgentConfigDir || process.env.PI_CODING_AGENT_DIR || INHERITED,
		packageDir: configuredEnv.PI_PACKAGE_DIR ?? "",
		worktree,
		folderWorktree,
	});
}
