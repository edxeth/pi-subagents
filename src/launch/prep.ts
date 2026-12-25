import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDefaults } from "../agents/definitions.ts";
import { getAgentConfigDir } from "../agents/config-dir.ts";
import { loadAgentDefaults } from "../agents/definitions.ts";
import { type ProjectTrustSource, trustedAgentProjectCwd } from "../agents/project-agent-trust.ts";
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
	withoutSpawnVariables,
} from "../launch-contract/child-launch-env.ts";
import { launcherFacts } from "./launcher-facts.ts";
import { launchSpawnPolicy, type SpawnPolicyResult } from "./spawn-policy.ts";
import type { RunningSubagent, SubagentParamsInput } from "../types.ts";
import { assertStoredPolicyValid } from "../session/launch-metadata-reader.ts";
import { buildAppendSystemInheritancePlan } from "./append-system.ts";
import { buildChildLaunchPlan, type ChildLaunchPlan, type ModelRegistryLike } from "./child-launch-plan.ts";
import { getExtensionLaunchArgs } from "./extensions.ts";
import { childTrustsProject, getApprovalLaunchArgs, getFlagsLaunchArgs } from "./process/child-project-trust.ts";
import { parseEnvString } from "./process/env.ts";
import { getLaunchEnvCollisions } from "./launch-overrides.ts";
import { openParentInbox } from "../messaging/parent-inbox.ts";
import { openTreeDirectory } from "../messaging/tree/tree-identity.ts";
import { removeEphemeralSession } from "../child-run/ephemeral-session.ts";
import { newRunUsageFile } from "../session/run-usage.ts";
import { completeMessageRules, launchMessageRules } from "../messaging/message-rules.ts";
import { resolveSubagentAutoExit, resolveSubagentNoSession, shouldPersistNoSessionForTimeoutWrapUp } from "./policy.ts";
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

export interface PreparedSubagentLaunch extends ChildLaunchPlan {
	sessionFile: string | null;
	identity: string;
	identityInSystemPrompt: boolean;
	autoExit?: boolean;
	spawnPolicy: SpawnPolicyResult;
}

export function loadLaunchAgentDefaults(
	agentName: string | undefined,
	cwdHint: string | undefined,
	ctx: ProjectTrustSource,
) {
	if (!agentName) return null;

	return loadAgentDefaults(agentName, resolveSubagentCwd(cwdHint ?? null, ctx.cwd), trustedAgentProjectCwd(ctx));
}

export async function prepareSubagentLaunch(params: SubagentParamsInput, ctx: SubagentLaunchContext, mode: ResumeMode) {
	const agentDefs = loadLaunchAgentDefaults(params.agent, params.cwd, ctx);
	const sessionFile = ctx.sessionManager.getSessionFile() ?? null;

	const childLaunchPlan = await buildChildLaunchPlan({
		params,
		agentDefs,
		parentCwd: ctx.cwd,
		parentSessionDir: sessionFile !== null ? dirname(sessionFile) : join(tmpdir(), "pi-subagents", "parentless"),
		modelRegistry: ctx.modelRegistry,
		parentModelRef: ctx.parentModelRef,
		parentThinking: ctx.parentThinking,
		mode,
	});

	const identity = buildIdentityBlock(agentDefs, params.systemPrompt);

	return {
		...childLaunchPlan,
		sessionFile,
		identity,
		identityInSystemPrompt: !!(agentDefs?.systemPromptMode && identity),
		autoExit: ctx.autoExit ?? resolveSubagentAutoExit(agentDefs, mode),
		spawnPolicy: launchSpawnPolicy(params.agent, agentDefs),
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
	return prepared.spawnPolicy.childBudget !== null;
}

export function getPreparedSkillInjection(prepared: PreparedSubagentLaunch) {
	return formatInjectedSkills(
		prepared.skillLaunchPlan.injectSkills,
		prepared.runtimePaths.targetCwdForSession,
		prepared.skillLaunchPlan.betterSkillsActive,
	);
}

export function getPreparedExtensionLaunchArgs(prepared: PreparedSubagentLaunch) {
	return getExtensionLaunchArgs(prepared.effectiveExtensions, isPreparedChildSpawningAllowed(prepared));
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
	const agentDir = persistedUserAgentConfigDir(metadata) ?? getAgentConfigDir();

	return buildAppendSystemInheritancePlan(agentDir, metadata).promptArgs;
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
	args.push(...getApprovalLaunchArgs(metadata, modeOverride ?? metadata.mode));
	args.push(...getFlagsLaunchArgs(metadata.flags));

	return args;
}

async function getPersistedSkillLaunchArgs(metadata: StoredSubagentLaunchMetadata, mode: ResumeMode) {
	const sourceCwd = metadata.cwd ?? process.cwd();
	const agentDir = persistedUserAgentConfigDir(metadata) ?? getAgentConfigDir();
	const projectTrusted = childTrustsProject(metadata, mode);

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
	| "autoExit"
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
	const collisions = getLaunchEnvCollisions(overrides, agentEnv);

	if (collisions.length > 0) {
		console.warn(`[pi-subagents] launchEnv overrides frontmatter env: ${collisions.join(", ")}`);
	}

	return { ...agentEnv, ...overrides };
}

export function freshLaunchEnv(
	prepared: FreshLaunchPlan,
	params: SubagentParamsInput,
	placement: FreshLaunchPlacement,
) {
	const { agentDefs, denySet, sessionFile, spawnPolicy, subagentSessionFile } = prepared;
	const { sessionMode, verifierAttempt, appendSystemPrompt, worktree, folderWorktree } = placement;
	const configuredEnv = configuredLaunchEnv(agentDefs, params.launchEnv);
	const spawningAllowed = isPreparedChildSpawningAllowed(prepared);
	const parentInbox = openParentInbox(sessionFile);
	// WARNING: open the tree for a verifier attempt too: opening it is what makes the launching session a member.
	const treeDirectory = openTreeDirectory();

	return childLaunchEnv(configuredEnv, {
		...launcherFacts(),
		name: params.name,
		agent: params.agent,
		sessionFile: subagentSessionFile,
		parentSession: sessionMode !== "standalone" && sessionFile ? sessionFile : undefined,
		autoExit: prepared.autoExit,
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
		deniedTools: spawningAllowed ? denySet : new Set([...denySet, ...SPAWNING_TOOL_NAMES]),
		execCommand: childHelperGetsExecCommand(prepared.effectiveTools, denySet, spawningAllowed),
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
