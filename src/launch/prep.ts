import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentDefaults } from "../agents/definitions.ts";
import { getAgentConfigDir, loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../agents/definitions.ts";
import { trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
import { getCacheRoot } from "../cache-paths.ts";
import {
	buildIdentityBlock,
	type StoredSubagentLaunchMetadata,
	type ResumeMode,
	type SubagentSessionMode,
} from "../session/session-files.ts";
import { PI_SUBAGENT_CONTEXT_WARN_STEP, PI_SUBAGENT_CONTEXT_WARN_THRESHOLD } from "../tools/context-reminders.ts";
import {
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD,
} from "../tools/timeout-reminders.ts";
import { execCommandOptInEnv, getSubagentToolLaunchArgs } from "../tools/policy.ts";
import { SPAWNING_TOOL_NAMES } from "../tools/tool-names.ts";
import { parseSpawnEnv, resolveSpawnPolicy, type SpawnPolicyResult } from "../spawn/policy.ts";
import type { RunningSubagent, SubagentParamsInput } from "../types.ts";
import { assertStoredPolicyValid } from "../session/launch-metadata-reader.ts";
import { buildAppendSystemInheritancePlan } from "./append-system.ts";
import { buildChildLaunchPlan, type ModelRegistryLike } from "./child-launch-plan.ts";
import {
	getFlagsLaunchArgs,
	getPersistedApprovalLaunchArgs,
	persistedChildTrustsProject,
} from "./child-project-trust.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { parseEnvString } from "./env.ts";
import { getLaunchEnvCollisions } from "./launch-overrides.ts";
import { PI_SUBAGENT_SKILL_VISIBILITY } from "./skill-visibility.ts";
import { openParentInbox } from "../runtime/parent-inbox.ts";
import { openTreeDirectory } from "../runtime/tree-identity.ts";
import { launchJobLogEnv } from "../runtime/job-log-folders.ts";
import { PI_SUBAGENT_TREE_DIR } from "../runtime/tree-membership.ts";
import { inboxPathForSession, removeInbox } from "../session/inbox.ts";
import { removeRunUsageFiles } from "../session/run-usage.ts";
import { launchMessageRules, messageRuleEnv, parentIdentityEnv } from "../runtime/message-rules.ts";
import { PI_SUBAGENT_REPLY_DEADLINE } from "../runtime/reply-deadline.ts";
import { resolveSubagentNoSession, shouldPersistNoSessionForTimeoutWrapUp } from "./policy.ts";
import { persistedUserAgentConfigDir, type ResolvedSubagentRuntimePaths, resolveSubagentCwd } from "./runtime-paths.ts";
import {
	buildSkillLaunchPlan,
	buildSourceSkillLaunchArgs,
	formatInjectedSkills,
	type SkillLaunchPlan,
} from "./skills.ts";

export { normalizeModelRef, resolveAvailableModelRef } from "./child-launch-plan.ts";

export {
	childTrustsProject,
	getApprovalLaunchArgs,
	getFlagsLaunchArgs,
	getPersistedApprovalLaunchArgs,
} from "./child-project-trust.ts";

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
	const callerEnv = parseSpawnEnv(process.env);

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
	if (!running.noSession) return;

	// WARNING: never throw here: callers run in the watcher's finally, where a throw replaces the child's result.
	try {
		removeInbox(inboxPathForSession(running.sessionFile));

		if (existsSync(running.sessionFile)) rmSync(running.sessionFile, { force: true });
		removeRunUsageFiles(running.sessionFile);
	} catch {}
}

export function getPreparedRoleBlock(prepared: PreparedSubagentLaunch) {
	return prepared.identity && !prepared.identityInSystemPrompt ? `\n\n${prepared.identity}` : "";
}

export function getPreparedDirectTask(prepared: PreparedSubagentLaunch, task: string) {
	return prepared.identity && !prepared.identityInSystemPrompt ? `${prepared.identity}\n\n${task}` : task;
}

export type BaseSubagentEnvLaunch = Pick<
	PreparedSubagentLaunch,
	"agentDefs" | "denySet" | "effectiveExtensions" | "effectiveTools" | "sessionFile" | "spawnPolicy"
> & {
	runtimePaths: Pick<ResolvedSubagentRuntimePaths, "localAgentConfigDir">;
	skillLaunchPlan: Pick<SkillLaunchPlan, "visibilitySpec">;
};

type ChildEnvVars = Record<string, string>;

function applyFrontmatterEnvVars(envVars: ChildEnvVars, agentDefs: AgentDefaults | null) {
	if (!agentDefs?.env) return;
	const configuredEnv = parseEnvString(agentDefs.env);
	deleteReservedSpawnKeys(configuredEnv);
	Object.assign(envVars, configuredEnv);
}

function applyLaunchEnvVars(
	envVars: ChildEnvVars,
	agentDefs: AgentDefaults | null,
	launchEnv: Record<string, string> | undefined,
) {
	if (!launchEnv || Object.keys(launchEnv).length === 0) return;
	const copied = { ...launchEnv };
	deleteReservedSpawnKeys(copied);
	const collisions = getLaunchEnvCollisions(copied, agentDefs?.env);

	if (collisions.length > 0) {
		console.warn(`[pi-subagents] launchEnv overrides frontmatter env: ${collisions.join(", ")}`);
	}

	Object.assign(envVars, copied);
}

function applyAgentConfigDirEnvVar(envVars: ChildEnvVars, localAgentConfigDir: string | null) {
	if (localAgentConfigDir) {
		envVars.PI_CODING_AGENT_DIR = localAgentConfigDir;
	} else if (process.env.PI_CODING_AGENT_DIR) {
		envVars.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
	}
}

function putVerbatimEnvVar(envVars: ChildEnvVars, key: string, value: string | undefined) {
	envVars[key] = value ?? "";
}

function putNumericEnvVar(envVars: ChildEnvVars, key: string, value: number | undefined) {
	envVars[key] = value ? String(value) : "";
}

function applyTimeoutEnvVars(envVars: ChildEnvVars, agentDefs: AgentDefaults | null) {
	putVerbatimEnvVar(envVars, PI_SUBAGENT_CONTEXT_WARN_THRESHOLD, agentDefs?.contextWarnThreshold);
	putVerbatimEnvVar(envVars, PI_SUBAGENT_CONTEXT_WARN_STEP, agentDefs?.contextWarnStep);
	putNumericEnvVar(envVars, PI_SUBAGENT_TIMEOUT, agentDefs?.timeout);
	putNumericEnvVar(envVars, PI_SUBAGENT_IDLE_TIMEOUT, agentDefs?.idleTimeout);
	putNumericEnvVar(envVars, PI_SUBAGENT_REPLY_DEADLINE, agentDefs?.replyDeadline);
	putVerbatimEnvVar(envVars, PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD, agentDefs?.timeoutWarnThreshold);
}

function applySpawnEnvVars(envVars: ChildEnvVars, denySet: Set<string>, spawnPolicy: SpawnPolicyResult) {
	envVars.PI_SUBAGENT_SPAWN_BUDGET = String(spawnPolicy.childBudget ?? 0);
	envVars.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE =
		spawnPolicy.effectiveWidth === null ? "" : String(spawnPolicy.effectiveWidth);
	envVars.PI_SUBAGENT_SPAWNABLE = spawnPolicy.spawnableAgents === true ? "true" : spawnPolicy.spawnableAgents.join(",");
	const deniedTools = new Set(denySet);

	if (spawnPolicy.childBudget === null) {
		for (const toolName of SPAWNING_TOOL_NAMES) deniedTools.add(toolName);
	}

	envVars.PI_DENY_TOOLS = [...deniedTools].join(",");
}

export function getBaseSubagentEnvVars(
	prepared: BaseSubagentEnvLaunch,
	params: SubagentParamsInput,
	resolveEffectiveSessionMode: (params: SubagentParamsInput, agentDefs: AgentDefaults | null) => SubagentSessionMode,
) {
	const envVars: ChildEnvVars = {};
	envVars.PI_PACKAGE_DIR = "";

	applyFrontmatterEnvVars(envVars, prepared.agentDefs);
	applyLaunchEnvVars(envVars, prepared.agentDefs, params.launchEnv);
	applyAgentConfigDirEnvVar(envVars, prepared.runtimePaths.localAgentConfigDir);

	if (prepared.effectiveExtensions !== undefined) {
		envVars.PI_SUBAGENT_EXTENSIONS = prepared.effectiveExtensions.join(",");
	}

	// WARNING: set unconditionally: an inherited or frontmatter value must never leak child-local annotations to a grandchild.
	envVars[PI_SUBAGENT_SKILL_VISIBILITY] = prepared.skillLaunchPlan.visibilitySpec;

	applyTimeoutEnvVars(envVars, prepared.agentDefs);
	envVars.PI_SUBAGENT_NAME = params.name;
	envVars.PI_SUBAGENT_AGENT = params.agent ?? "";
	const spawnPolicy = prepared.spawnPolicy ?? resolvePreparedSpawnPolicy(params, prepared.agentDefs);
	applySpawnEnvVars(envVars, prepared.denySet, spawnPolicy);
	Object.assign(
		envVars,
		execCommandOptInEnv(prepared.effectiveTools, prepared.denySet, spawnPolicy.childBudget !== null),
	);
	const sessionMode = resolveEffectiveSessionMode(params, prepared.agentDefs);

	// WARNING: set these unconditionally: a child inherits its caller's environment, so an unset key leaks the caller's own value.
	envVars.PI_SUBAGENT_PARENT_SESSION = sessionMode !== "standalone" && prepared.sessionFile ? prepared.sessionFile : "";
	envVars.PI_SUBAGENT_SURFACE = "";
	envVars.PI_SUBAGENT_PARENT_INBOX = openParentInbox(prepared.sessionFile);
	envVars[PI_SUBAGENT_TREE_DIR] = openTreeDirectory();
	Object.assign(envVars, launchJobLogEnv());
	Object.assign(envVars, messageRuleEnv(launchMessageRules(prepared.agentDefs)), parentIdentityEnv());
	envVars.PI_SUBAGENT_CACHE_DIR = getCacheRoot();

	return envVars;
}

const RESERVED_SPAWN_ENV_KEYS = [
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWNABLE",
];

function deleteReservedSpawnKeys(env: Record<string, string>) {
	for (const key of RESERVED_SPAWN_ENV_KEYS) delete env[key];
}
