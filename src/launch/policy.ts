import { parseTimeoutWarnThreshold } from "../launch-contract/child-launch-env.ts";
import { join } from "node:path";
import type { AgentDefaults } from "../agents/definitions.ts";
import { getAgentConfigDir } from "../agents/config-dir.ts";
import { herdrAppRequiredMessage, isHerdrAppSetup } from "../mux.ts";
import type { ResumeMode, SubagentSessionMode } from "../session/session-files.ts";
import type { ParentClosePolicy, RunningSubagent, SubagentParamsInput, SubagentTimeoutBudget } from "../types.ts";

export function getSubagentAgentRequirementError(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
) {
	if (!params.agent) return "Error: agent is required for subagent launches.";

	if (!agentDefs) {
		const globalDir = join(getAgentConfigDir(), "agents");

		return `Error: agent "${params.agent}" was not found in ${globalDir} or, in a project this session trusts, .pi/agents/.`;
	}

	return null;
}

export function resolveSubagentBlocking(agentDefs: AgentDefaults | null) {
	return agentDefs?.async === false;
}

export function shouldUseBackgroundLaunch(
	params: Pick<SubagentParamsInput, "background">,
	agentDefs: AgentDefaults | null,
	hasUI: boolean,
) {
	return agentDefs?.llmAsVerifier === true || (params.background ?? agentDefs?.mode === "background") || !hasUI;
}

export function isInteractiveAgent(agentDefs: Pick<AgentDefaults, "mode" | "llmAsVerifier"> | null) {
	return agentDefs?.mode !== "background" && agentDefs?.llmAsVerifier !== true;
}

export function lacksInteractivePane(hasUI: boolean) {
	return hasUI && !isHerdrAppSetup();
}

export function getHerdrAppLaunchError(
	params: Partial<Pick<SubagentParamsInput, "agent">>,
	agentDefs: AgentDefaults | null,
	hasUI: boolean,
) {
	if (!agentDefs || !isInteractiveAgent(agentDefs) || !lacksInteractivePane(hasUI)) return null;

	return herdrAppRequiredMessage([params.agent ?? "this agent"]);
}

// WARNING: a background child has no operator who could close it, so it always exits by itself.
export function resolveSubagentAutoExit(agentDefs: Pick<AgentDefaults, "autoExit"> | null, mode: ResumeMode) {
	return mode === "background" ? true : agentDefs?.autoExit;
}

export function resolveSubagentNoContextFiles(agentDefs: AgentDefaults | null) {
	return agentDefs?.noContextFiles ?? false;
}

export function resolveSubagentNoSession(agentDefs: AgentDefaults | null) {
	return agentDefs?.noSession ?? false;
}

export function resolveEffectiveSessionMode(agentDefs: AgentDefaults | null) {
	return (agentDefs?.sessionMode ?? "lineage-only") satisfies SubagentSessionMode;
}

export function resolveTaskSessionMode(agentDefs: AgentDefaults | null) {
	const sessionMode = resolveEffectiveSessionMode(agentDefs);
	const forksForNoSession = resolveSubagentNoSession(agentDefs) && sessionMode !== "standalone";

	return (forksForNoSession ? "fork" : sessionMode) satisfies SubagentSessionMode;
}

const WORKTREE_DEFAULT_ENV = "PI_SUBAGENT_WORKTREE";

export function resolveSubagentWorktree(
	agentDefs: Pick<AgentDefaults, "worktree" | "llmAsVerifier"> | null,
	env: Readonly<Record<string, string | undefined>> = process.env,
) {
	if (agentDefs?.llmAsVerifier === true) return false;

	return agentDefs?.worktree ?? env[WORKTREE_DEFAULT_ENV] === "1";
}

export function resolveSubagentReportContextUsage(agentDefs: Pick<AgentDefaults, "reportContextUsage"> | null) {
	return agentDefs?.reportContextUsage ?? true;
}

export function resolveSubagentIdleAlert(seconds: number | undefined) {
	return seconds === undefined ? {} : { idleAlertSeconds: seconds };
}

function resolveSubagentTimeoutBudget(source: SubagentTimeoutSource | null | undefined) {
	const timeoutSeconds = source?.timeout;
	const idleTimeoutSeconds = source?.idleTimeout;

	if (!timeoutSeconds && !idleTimeoutSeconds) return undefined;

	const budget: SubagentTimeoutBudget = {};

	if (timeoutSeconds) budget.timeoutSeconds = timeoutSeconds;

	if (idleTimeoutSeconds) budget.idleTimeoutSeconds = idleTimeoutSeconds;

	return budget;
}

export type SubagentTimeoutSource = Pick<
	AgentDefaults,
	"timeout" | "idleTimeout" | "timeoutWarnThreshold" | "onTimeout"
>;

type ChildTimeoutState = Pick<RunningSubagent, "timeoutBudget" | "timeoutBlocksResume" | "timeoutWarnThreshold">;

export function resolveSubagentTimeoutState(source: SubagentTimeoutSource | null | undefined) {
	const timeoutBudget = resolveSubagentTimeoutBudget(source);

	if (!timeoutBudget) return {} satisfies ChildTimeoutState;

	const state: ChildTimeoutState = { timeoutBudget };

	applyTimeoutWarnThreshold(state, source);
	applyTimeoutResumePolicy(state, source);

	return state;
}

function applyTimeoutWarnThreshold(state: ChildTimeoutState, source: SubagentTimeoutSource | null | undefined) {
	const timeoutWarnThreshold = parseTimeoutWarnThreshold(source?.timeoutWarnThreshold);

	if (timeoutWarnThreshold !== null) state.timeoutWarnThreshold = timeoutWarnThreshold;
}

function applyTimeoutResumePolicy(state: ChildTimeoutState, source: SubagentTimeoutSource | null | undefined) {
	if (source?.onTimeout === "block-resume") state.timeoutBlocksResume = true;
}

export function shouldPersistNoSessionForTimeoutWrapUp(source: SubagentTimeoutSource | null | undefined) {
	return resolveSubagentTimeoutState(source).timeoutWarnThreshold !== undefined;
}

export function resolveSubagentParentClosePolicy(agentDefs: Pick<AgentDefaults, "parentClosePolicy"> | null) {
	return (agentDefs?.parentClosePolicy ?? "terminate") satisfies ParentClosePolicy;
}

function applyModelOverrideLimits(
	enforced: SubagentParamsInput,
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
) {
	if (agentDefs?.allowModelOverride === false) return;

	if (params.model) enforced.model = params.model;

	if (params.thinking) enforced.thinking = params.thinking;
}

function applyRuntimeLaunchOverrides(enforced: SubagentParamsInput, params: SubagentParamsInput) {
	if (params.forcedCwd) enforced.forcedCwd = params.forcedCwd;

	if (params.launchEnv) enforced.launchEnv = params.launchEnv;
}

export function enforceAgentFrontmatter(params: SubagentParamsInput, agentDefs: AgentDefaults | null) {
	const blocking = resolveSubagentBlocking(agentDefs);

	const enforced: SubagentParamsInput = {
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		async: !blocking,
		blocking,
	};

	applyModelOverrideLimits(enforced, params, agentDefs);
	applyRuntimeLaunchOverrides(enforced, params);

	return enforced;
}
