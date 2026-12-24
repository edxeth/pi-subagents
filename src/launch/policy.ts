import { parseTimeoutWarnThreshold } from "./child-launch-env.ts";
import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentDefaults } from "../agents/definitions.ts";
import { getAgentConfigDir } from "../agents/definitions.ts";
import { herdrAppRequiredMessage, isHerdrAppSetup } from "../mux.ts";
import type { ParentClosePolicy, RunningSubagent, SubagentParamsInput, SubagentTimeoutBudget } from "../types.ts";

export function getSubagentAgentRequirementError(
	params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
) {
	if (!params.agent) {
		return {
			content: [
				{
					type: "text" as const,
					text: "Error: agent is required for subagent launches.",
				},
			],
			details: { error: "agent_required" },
		} satisfies AgentToolResult<Record<string, string>>;
	}

	if (!agentDefs) {
		const globalDir = join(getAgentConfigDir(), "agents");

		return {
			content: [
				{
					type: "text" as const,
					text: `Error: agent "${params.agent}" was not found in ${globalDir} or, in a project this session trusts, .pi/agents/.`,
				},
			],
			details: { error: "agent_not_found", agent: params.agent },
		} satisfies AgentToolResult<Record<string, string>>;
	}

	return null;
}

export function resolveSubagentBlocking(_params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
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

export function getHerdrAppLaunchError(
	params: Partial<Pick<SubagentParamsInput, "agent">>,
	agentDefs: AgentDefaults | null,
	hasUI: boolean,
) {
	if (!agentDefs || !hasUI || !isInteractiveAgent(agentDefs) || isHerdrAppSetup()) return null;

	return herdrAppRequiredMessage([params.agent ?? "this agent"]);
}

function resolveSubagentAsync(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null) {
	return !resolveSubagentBlocking(params, agentDefs);
}

export function resolveSubagentNoContextFiles(agentDefs: AgentDefaults | null) {
	return agentDefs?.noContextFiles ?? false;
}

export function resolveSubagentNoSession(agentDefs: AgentDefaults | null) {
	return agentDefs?.noSession ?? false;
}

const WORKTREE_DEFAULT_ENV = "PI_SUBAGENT_WORKTREE";

export function resolveSubagentWorktree(
	agentDefs: Pick<AgentDefaults, "worktree" | "llmAsVerifier"> | null,
	env: Readonly<Record<string, string | undefined>> = process.env,
) {
	if (agentDefs?.llmAsVerifier === true) return false;

	return agentDefs?.worktree ?? env[WORKTREE_DEFAULT_ENV] === "1";
}

export function resolveSubagentReportContextUsage(agentDefs: AgentDefaults | null) {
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

export function resolveSubagentParentClosePolicy(agentDefs: AgentDefaults | null) {
	return (agentDefs?.parentClosePolicy ?? "terminate") satisfies ParentClosePolicy;
}

function isSchemeLikePath(value: string) {
	return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[a-zA-Z]:[\\/]/.test(value);
}

function resolveSubagentExtensionSource(source: string, baseDir: string) {
	const trimmed = source.trim();

	if (!trimmed) return trimmed;

	if (isSchemeLikePath(trimmed)) return trimmed;

	if (trimmed === "~") return homedir();

	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));

	if (trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));

	return resolve(baseDir, trimmed);
}

export function resolveSubagentExtensions(agentDefs: AgentDefaults | null) {
	if (!agentDefs?.extensions) return undefined;
	const raw = agentDefs.extensions.trim().toLowerCase();

	if (raw === "all") return undefined;

	if (raw === "none") return [];

	if (raw === "false" || raw === "off" || raw === "[]") {
		throw new Error(
			`Invalid extensions value "${agentDefs.extensions}". Use "all", "none", or a comma-separated extension allowlist.`,
		);
	}

	const baseDir = agentDefs.cwdBase ?? process.cwd();

	const resolved = agentDefs.extensions
		.split(",")
		.map((source) => source.trim())
		.filter(Boolean)
		.map((source) => resolveSubagentExtensionSource(source, baseDir));

	return resolved.length > 0 ? [...new Set(resolved)] : [];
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
	const enforced: SubagentParamsInput = {
		name: params.name,
		task: params.task,
		title: params.title,
		agent: params.agent,
		async: resolveSubagentAsync(params, agentDefs),
		blocking: resolveSubagentBlocking(params, agentDefs),
	};

	applyModelOverrideLimits(enforced, params, agentDefs);
	applyRuntimeLaunchOverrides(enforced, params);

	return enforced;
}
