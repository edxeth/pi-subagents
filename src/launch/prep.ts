import { existsSync, rmSync } from "node:fs";
import { parseArgs } from "@earendil-works/pi-coding-agent";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentDefaults } from "../agents/definitions.ts";
import { loadAgentDefaults as loadAgentDefaultsFromDefinitions } from "../agents/definitions.ts";
import { getArtifactStorageRoot } from "../artifact-storage.ts";
import {
	buildIdentityBlock,
	type PersistedSubagentLaunchMetadata,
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
import { getSubagentToolLaunchArgs } from "../tools/policy.ts";
import { SPAWNING_TOOL_NAMES } from "../tools/tool-names.ts";
import { parseSpawnEnv, resolveSpawnPolicy, type SpawnPolicyResult } from "../spawn/policy.ts";
import type { RunningSubagent, SubagentParamsInput } from "../types.ts";
import { assertStoredPolicyValid } from "../session/launch-metadata-reader.ts";
import { buildAppendSystemInheritancePlan } from "./append-system.ts";
import { parseCommandWords } from "./child-command.ts";
import { buildChildLaunchPlan, type ModelRegistryLike } from "./child-launch-plan.ts";
import { CHILD_CONTEXT_BOUNDARY_SYSTEM_PROMPT } from "./context-boundary.ts";
import { parseEnvString } from "./env.ts";
import { getLaunchEnvCollisions } from "./launch-overrides.ts";
import { PI_SUBAGENT_SKILL_VISIBILITY } from "./skill-visibility.ts";
import { openParentInbox } from "../runtime/parent-inbox.ts";
import { openTreeDirectory } from "../runtime/tree-identity.ts";
import { PI_SUBAGENT_TREE_DIR } from "../runtime/tree-membership.ts";
import { inboxPathForSession, removeInbox } from "../session/inbox.ts";
import { launchMessageRules, messageRuleEnv, parentIdentityEnv } from "../runtime/message-rules.ts";
import { PI_SUBAGENT_REPLY_DEADLINE } from "../runtime/reply-deadline.ts";
import { resolveSubagentNoSession, shouldPersistNoSessionForTimeoutWrapUp } from "./policy.ts";
import { type ResolvedSubagentRuntimePaths, resolveSubagentCwd } from "./runtime-paths.ts";
import {
	buildSkillLaunchPlan,
	buildSourceSkillLaunchArgs,
	formatInjectedSkills,
	type SkillLaunchPlan,
} from "./skills.ts";

export { normalizeModelRef, resolveAvailableModelRef } from "./child-launch-plan.ts";

export interface SubagentLaunchContext {
	sessionManager: {
		getSessionFile(): string | null | undefined;
		getSessionId(): string;
		getLeafId?(): string | null;
	};
	cwd: string;
	modelRegistry?: ModelRegistryLike;

	launchToolCallId?: string;
	/** Override for auto-exit (used in headless mode to force auto-exit on). */
	autoExit?: boolean;
	/** Parent model ref to inherit when the agent frontmatter doesn't define a model. */
	parentModelRef?: string;
	/** Parent thinking level to inherit when the agent frontmatter doesn't define thinking. */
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
	/** Original agent-level auto-exit, preserved before any headless-mode override. */
	agentAutoExit?: boolean;
	spawnPolicy?: SpawnPolicyResult;
}

function loadAgentDefaults(
	agentName: string,
	cwdHint: string | null | undefined,
	baseCwd: string,
): AgentDefaults | null {
	return loadAgentDefaultsFromDefinitions(agentName, cwdHint, baseCwd, resolveSubagentCwd);
}

function resolvePreparedSpawnPolicy(params: SubagentParamsInput, agentDefs: AgentDefaults | null): SpawnPolicyResult {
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
): Promise<PreparedSubagentLaunch> {
	const agentDefs = params.agent ? loadAgentDefaults(params.agent, params.cwd, ctx.cwd) : null;
	const spawnPolicy = resolvePreparedSpawnPolicy(params, agentDefs);
	// Preserve the original agent-level auto-exit before any headless-mode override
	// so that persisted metadata always reflects the agent file, not the runtime override.
	const agentAutoExit = agentDefs?.autoExit;

	// Apply headless-mode auto-exit override so downstream consumers (mode hint,
	// env vars, running state) all see the effective runtime value.
	if (ctx.autoExit !== undefined && agentDefs) {
		agentDefs.autoExit = ctx.autoExit;
	}

	const sessionFile = ctx.sessionManager.getSessionFile() ?? null;
	// When there is no parent session file (pi --no-session), standalone
	// no-session children can still launch with a tmpdir fallback.
	// Lineage-tracked children (lineage-only / fork) will fail later in
	// seedSubagentSessionFile with a clear error.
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
		// An internal caller may choose the child session file before planning (`LaunchRuntimeOverrides.sessionFile`).
		subagentSessionFile: params.sessionFile ?? subagentSessionFile,
		sessionTitle,
		denySet,
		effectiveExtensions,
		identity,
		identityInSystemPrompt,
		agentAutoExit,
		spawnPolicy,
	};
}

/**
 * Child CLI args for a resolved model. The thinking level goes in its own
 * `--thinking` flag: a joined `--model id:high` would make Pi pick a
 * registered model whose ID is `id:high` instead of `id` at level `high`.
 */
function modelLaunchArgs(model: string | undefined, thinking: string | undefined): string[] {
	if (!model) return [];

	return thinking ? ["--model", model, "--thinking", thinking] : ["--model", model];
}

export function getPreparedModelArgs(prepared: PreparedSubagentLaunch): string[] {
	return modelLaunchArgs(prepared.effectiveModel, prepared.effectiveThinking);
}

/**
 * Whether the child actually holds a spawn grant. Mirrors the rule the env
 * builder uses for PI_DENY_TOOLS: a null child budget means no spawning tools.
 */
export function isPreparedChildSpawningAllowed(prepared: Pick<PreparedSubagentLaunch, "spawnPolicy">): boolean {
	return (prepared.spawnPolicy?.childBudget ?? null) !== null;
}

export function getPreparedSkillList(_prepared: PreparedSubagentLaunch): string[] {
	return [];
}

export function getPreparedSkillInjection(prepared: PreparedSubagentLaunch): string {
	return formatInjectedSkills(
		prepared.skillLaunchPlan.injectSkills,
		prepared.runtimePaths.effectiveCwd ?? process.cwd(),
		prepared.skillLaunchPlan.betterSkillsActive,
	);
}

export function getPreparedSkillLaunchArgs(prepared: PreparedSubagentLaunch): string[] {
	return prepared.skillLaunchPlan.launchArgs;
}

/**
 * Entry point of this extension, used to force-load pi-subagents into a child
 * whose `extensions:` list replaced the inherited set.
 */
export function getSubagentsExtensionPath(): string {
	return join(dirname(dirname(fileURLToPath(import.meta.url))), "index.ts");
}

/**
 * Whether an `extensions:` list already brings in pi-subagents, in which case
 * force-loading it again would register its tools twice.
 */
function includesSubagentsExtension(extensionSpecs: string[]): boolean {
	return extensionSpecs.some((spec) => /(^|[/@:])pi-subagents(\b|[/@])/.test(spec.trim()));
}

export function getExtensionLaunchArgs(
	extensionSpecs: string[] | undefined,
	mandatoryExtensionPath: string,
	spawningAllowed = false,
): string[] {
	const args: string[] = [];

	if (extensionSpecs !== undefined) args.push("--no-extensions");
	args.push("-e", mandatoryExtensionPath);

	for (const extension of extensionSpecs ?? []) args.push("-e", extension);

	// `extensions:` replaces the inherited extension set, which would otherwise
	// drop pi-subagents itself and leave a granted child without the tools that
	// `spawning` promised. Load it after the child's selected extensions so a
	// later extension cannot replace the active tool set and silently drop the
	// spawning tools that this extension registers.
	if (spawningAllowed && extensionSpecs !== undefined && !includesSubagentsExtension(extensionSpecs)) {
		args.push("-e", getSubagentsExtensionPath());
	}

	return args;
}

export function getFlagsLaunchArgs(flags: string | undefined): string[] {
	if (!flags?.trim()) return [];

	return parseCommandWords(flags);
}

export function getApprovalLaunchArgs(
	agentDefs: Pick<AgentDefaults, "trustProject"> | null | undefined,
	mode: ResumeMode,
): string[] {
	if (mode === "background") return ["--no-approve"];

	return agentDefs?.trustProject === true ? ["--approve"] : ["--no-approve"];
}

export function getPersistedApprovalLaunchArgs(
	metadata: Pick<PersistedSubagentLaunchMetadata, "trustProject"> | undefined,
	mode: ResumeMode,
): string[] {
	if (mode === "background") return ["--no-approve"];

	return metadata?.trustProject === true ? ["--approve"] : ["--no-approve"];
}

export function getPreparedExtensionLaunchArgs(
	prepared: PreparedSubagentLaunch,
	mandatoryExtensionPath: string,
): string[] {
	return getExtensionLaunchArgs(
		prepared.effectiveExtensions,
		mandatoryExtensionPath,
		isPreparedChildSpawningAllowed(prepared),
	);
}

export function getPreparedSessionLaunchArgs(
	prepared: Pick<PreparedSubagentLaunch, "agentDefs" | "subagentSessionFile" | "sessionTitle">,
): string[] {
	const useInMemorySession =
		resolveSubagentNoSession(prepared.agentDefs) && !shouldPersistNoSessionForTimeoutWrapUp(prepared.agentDefs);

	const args = useInMemorySession
		? ["--session", prepared.subagentSessionFile, "--no-session"]
		: ["--session", prepared.subagentSessionFile];

	if (prepared.sessionTitle) args.push("--name", prepared.sessionTitle);

	return args;
}

export function getPersistedPromptLaunchArgs(metadata: StoredSubagentLaunchMetadata | undefined): string[] {
	return buildAppendSystemInheritancePlan({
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
): Promise<string[]> {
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

/**
 * The skill args of a resumed or restarted child. A worktree child runs in its
 * worktree, where Pi would discover project skills from the worktree instead
 * of the source cwd, so it gets the skills Pi discovers at the source cwd
 * under the child's project trust, as at its launch (`childSkillLaunchArgs`).
 */
async function getPersistedSkillLaunchArgs(
	metadata: StoredSubagentLaunchMetadata,
	mode: ResumeMode,
): Promise<string[]> {
	const sourceCwd = metadata.cwd ?? process.cwd();

	const plan = await buildSkillLaunchPlan(
		metadata.skills,
		undefined,
		sourceCwd,
		metadata.agentConfigDir,
		metadata.extensions,
	);

	if (!metadata.worktree) return plan.launchArgs;

	// Pi's own parser reads the trust flags, so an option value that looks like a flag is no approval.
	const trustArgs = [...getPersistedApprovalLaunchArgs(metadata, mode), ...getFlagsLaunchArgs(metadata.flags)];

	return buildSourceSkillLaunchArgs(plan, {
		cwd: sourceCwd,
		agentDir: metadata.agentConfigDir,
		extensionSpecs: metadata.extensions,
		projectTrusted: parseArgs(trustArgs).projectTrustOverride === true,
	});
}

/**
 * Remove a `no-session` child's temporary session path and its inbox once the
 * child ended. Nobody can resume it, so letters in the inbox would only keep
 * message text on disk (ADR 0006, "Session without a file"). The child removes
 * its own inbox when it quits; this also covers a kill, a crash, messaging off
 * and a letter written after the child quit.
 */
export function cleanupNoSessionSessionFile(running: Pick<RunningSubagent, "noSession" | "sessionFile">): void {
	if (!running.noSession) return;

	// Best effort, as before: the callers run in the watcher's `finally`, where a throw would replace the child's result.
	try {
		removeInbox(inboxPathForSession(running.sessionFile));

		if (existsSync(running.sessionFile)) rmSync(running.sessionFile, { force: true });
	} catch {}
}

export function getPreparedRoleBlock(prepared: PreparedSubagentLaunch): string {
	return prepared.identity && !prepared.identityInSystemPrompt ? `\n\n${prepared.identity}` : "";
}

/**
 * The task for a child that continues inherited context (a fork, or a
 * `no-session` child, which inherits context the same way). Its boundary
 * message tells it not to take a role from the inherited history, so the
 * agent body must arrive with the task unless the system prompt carries it.
 */
export function getPreparedDirectTask(prepared: PreparedSubagentLaunch, task: string): string {
	return prepared.identity && !prepared.identityInSystemPrompt ? `${prepared.identity}\n\n${task}` : task;
}

/** The launch facts the child env is derived from. */
export type BaseSubagentEnvLaunch = Pick<
	PreparedSubagentLaunch,
	"agentDefs" | "denySet" | "effectiveExtensions" | "sessionFile" | "spawnPolicy"
> & {
	runtimePaths: Pick<ResolvedSubagentRuntimePaths, "localAgentConfigDir">;
	skillLaunchPlan: Pick<SkillLaunchPlan, "visibilitySpec">;
};

type ChildEnvVars = Record<string, string>;

/** Frontmatter `env:` vars merge first; reserved spawn keys cannot pass through them. */
function applyFrontmatterEnvVars(envVars: ChildEnvVars, agentDefs: AgentDefaults | null): void {
	if (!agentDefs?.env) return;
	const configuredEnv = parseEnvString(agentDefs.env);
	deleteReservedSpawnKeys(configuredEnv);
	Object.assign(envVars, configuredEnv);
}

/** Internal per-candidate launchEnv merges on top of frontmatter env and wins on collision, with a warning. */
function applyLaunchEnvVars(
	envVars: ChildEnvVars,
	agentDefs: AgentDefaults | null,
	launchEnv: Record<string, string> | undefined,
): void {
	if (!launchEnv || Object.keys(launchEnv).length === 0) return;
	const copied = { ...launchEnv };
	deleteReservedSpawnKeys(copied);
	const collisions = getLaunchEnvCollisions(copied, agentDefs?.env);

	if (collisions.length > 0) {
		console.warn(`[pi-subagents] launchEnv overrides frontmatter env: ${collisions.join(", ")}`);
	}

	Object.assign(envVars, copied);
}

/** The child's Pi config dir: the launch-resolved one, or the parent's inherited dir when unresolved. */
function applyAgentConfigDirEnvVar(envVars: ChildEnvVars, localAgentConfigDir: string | null): void {
	if (localAgentConfigDir) {
		envVars.PI_CODING_AGENT_DIR = localAgentConfigDir;
	} else if (process.env.PI_CODING_AGENT_DIR) {
		envVars.PI_CODING_AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
	}
}

/** A decided value is written verbatim; an undecided one is blank. */
function putVerbatimEnvVar(envVars: ChildEnvVars, key: string, value: string | undefined): void {
	envVars[key] = value ?? "";
}

/** A numeric budget is stringified when set; blank when undecided. */
function putNumericEnvVar(envVars: ChildEnvVars, key: string, value: number | undefined): void {
	envVars[key] = value ? String(value) : "";
}

/** Timeout and context-warning budgets surface as empty strings when undecided. */
function applyTimeoutEnvVars(envVars: ChildEnvVars, agentDefs: AgentDefaults | null): void {
	putVerbatimEnvVar(envVars, PI_SUBAGENT_CONTEXT_WARN_THRESHOLD, agentDefs?.contextWarnThreshold);
	putVerbatimEnvVar(envVars, PI_SUBAGENT_CONTEXT_WARN_STEP, agentDefs?.contextWarnStep);
	putNumericEnvVar(envVars, PI_SUBAGENT_TIMEOUT, agentDefs?.timeout);
	putNumericEnvVar(envVars, PI_SUBAGENT_IDLE_TIMEOUT, agentDefs?.idleTimeout);
	putNumericEnvVar(envVars, PI_SUBAGENT_REPLY_DEADLINE, agentDefs?.replyDeadline);
	putVerbatimEnvVar(envVars, PI_SUBAGENT_TIMEOUT_WARN_THRESHOLD, agentDefs?.timeoutWarnThreshold);
}

function applySpawnEnvVars(envVars: ChildEnvVars, denySet: Set<string>, spawnPolicy: SpawnPolicyResult): void {
	envVars.PI_SUBAGENT_SPAWN_BUDGET = String(spawnPolicy.childBudget ?? 0);
	envVars.PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE =
		spawnPolicy.effectiveWidth === null ? "" : String(spawnPolicy.effectiveWidth);
	envVars.PI_SUBAGENT_SPAWNABLE = spawnPolicy.spawnableAgents === true ? "true" : spawnPolicy.spawnableAgents.join(",");
	// A null child budget removes the spawning capability entirely.
	const deniedTools = new Set(denySet);

	if (spawnPolicy.childBudget === null) {
		for (const toolName of SPAWNING_TOOL_NAMES) deniedTools.add(toolName);
	}

	if (deniedTools.size > 0) envVars.PI_DENY_TOOLS = [...deniedTools].join(",");
}

export function getBaseSubagentEnvVars(
	prepared: BaseSubagentEnvLaunch,
	params: SubagentParamsInput,
	resolveEffectiveSessionMode: (params: SubagentParamsInput, agentDefs: AgentDefaults | null) => SubagentSessionMode,
) {
	const envVars: ChildEnvVars = {};
	envVars.PI_PACKAGE_DIR = "";

	// Frontmatter env merges first, then per-candidate launchEnv on top (it wins
	// on collision, with a warning), so internal PI vars below can still override both.
	applyFrontmatterEnvVars(envVars, prepared.agentDefs);
	applyLaunchEnvVars(envVars, prepared.agentDefs, params.launchEnv);
	applyAgentConfigDirEnvVar(envVars, prepared.runtimePaths.localAgentConfigDir);

	if (prepared.effectiveExtensions !== undefined) {
		envVars.PI_SUBAGENT_EXTENSIONS = prepared.effectiveExtensions.join(",");
	}

	// Unconditional on purpose: an inherited or frontmatter-injected value must
	// never leak child-local annotations into a plain or `skills: all` grandchild.
	// Uses the plan's validated spec so the launch-time grammar check is the
	// single source of truth for what the child receives.
	envVars[PI_SUBAGENT_SKILL_VISIBILITY] = prepared.skillLaunchPlan.visibilitySpec;

	if (process.env.PI_SUBAGENT_ENABLE_SET_TAB_TITLE === "1") {
		envVars.PI_SUBAGENT_ENABLE_SET_TAB_TITLE = "1";
	}

	applyTimeoutEnvVars(envVars, prepared.agentDefs);
	envVars.PI_SUBAGENT_NAME = params.name;
	envVars.PI_SUBAGENT_AGENT = params.agent ?? "";
	const spawnPolicy = prepared.spawnPolicy ?? resolvePreparedSpawnPolicy(params, prepared.agentDefs);
	applySpawnEnvVars(envVars, prepared.denySet, spawnPolicy);
	const sessionMode = resolveEffectiveSessionMode(params, prepared.agentDefs);

	if (sessionMode !== "standalone" && prepared.sessionFile) envVars.PI_SUBAGENT_PARENT_SESSION = prepared.sessionFile;
	envVars.PI_SUBAGENT_PARENT_INBOX = openParentInbox(prepared.sessionFile);
	envVars[PI_SUBAGENT_TREE_DIR] = openTreeDirectory();
	Object.assign(envVars, messageRuleEnv(launchMessageRules(prepared.agentDefs)), parentIdentityEnv());
	envVars.PI_ARTIFACT_PROJECT_ROOT = getArtifactStorageRoot();

	return envVars;
}

const RESERVED_SPAWN_ENV_KEYS = [
	"PI_SUBAGENT_SPAWN_DEPTH",
	"PI_SUBAGENT_SPAWN_WIDTH",
	"PI_SUBAGENT_SPAWN_WIDTH_EFFECTIVE",
	"PI_SUBAGENT_SPAWN_BUDGET",
	"PI_SUBAGENT_SPAWNABLE",
];

function deleteReservedSpawnKeys(env: Record<string, string>): void {
	for (const key of RESERVED_SPAWN_ENV_KEYS) delete env[key];
}
