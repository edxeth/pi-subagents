import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { AgentDefaults } from "../agents/definitions.ts";
import { getAgentConfigDir } from "../agents/definitions.ts";
import { isMuxAvailable } from "../mux.ts";
import { parseTimeoutWarnThreshold } from "../tools/timeout-reminders.ts";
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
		};
	}

	if (!agentDefs) {
		const globalDir = join(getAgentConfigDir(), "agents");

		return {
			content: [
				{
					type: "text" as const,
					text: `Error: agent "${params.agent}" was not found in .pi/agents/ or ${globalDir}.`,
				},
			],
			details: { error: "agent_not_found", agent: params.agent },
		};
	}

	return null;
}

export function getSubagentAgentOverrideError(_params: Partial<SubagentParamsInput>, _agentDefs: AgentDefaults | null) {
	// Named-agent frontmatter is authoritative by default. Call-time model and
	// thinking overrides are allowed unless the definition opts out with
	// allow-model-override: false; other call-time runtime fields are ignored
	// instead of rejected.
	return null;
}

export function resolveSubagentBlocking(
	_params: Partial<SubagentParamsInput>,
	agentDefs: AgentDefaults | null,
): boolean {
	return agentDefs?.async === false;
}

export function shouldUseBackgroundLaunch(
	params: Pick<SubagentParamsInput, "background">,
	agentDefs: AgentDefaults | null,
	hasUI: boolean,
): boolean {
	return (
		agentDefs?.llmAsVerifier === true ||
		(params.background ?? agentDefs?.mode === "background") ||
		!hasUI ||
		!isMuxAvailable()
	);
}

function resolveSubagentAsync(params: Partial<SubagentParamsInput>, agentDefs: AgentDefaults | null): boolean {
	return !resolveSubagentBlocking(params, agentDefs);
}

export function resolveSubagentNoContextFiles(agentDefs: AgentDefaults | null): boolean {
	return agentDefs?.noContextFiles ?? false;
}

export function resolveSubagentNoSession(agentDefs: AgentDefaults | null): boolean {
	return agentDefs?.noSession ?? false;
}

/**
 * Why a launch runs in a child worktree: the agent's `worktree: true`
 * ("agent"), `PI_SUBAGENT_WORKTREE=1` for an agent without the field
 * ("global-default"), or not at all ("off"). The two "on" answers differ
 * where no worktree can be made (outside a repository, no commits): the
 * agent's choice fails the launch, the global default alone falls back to
 * the parent's folder. llm-as-a-verifier agents run their attempts in
 * worktrees of their own, so the field changes nothing for them.
 */
export type SubagentWorktreeChoice = "agent" | "global-default" | "off";

export function resolveSubagentWorktree(
	agentDefs: Pick<AgentDefaults, "worktree" | "llmAsVerifier"> | null,
	env: { PI_SUBAGENT_WORKTREE?: string } = process.env,
): SubagentWorktreeChoice {
	if (agentDefs?.llmAsVerifier === true) return "off";

	if (agentDefs?.worktree !== undefined) return agentDefs.worktree ? "agent" : "off";

	return env.PI_SUBAGENT_WORKTREE === "1" ? "global-default" : "off";
}

export function resolveSubagentReportContextUsage(agentDefs: AgentDefaults | null): boolean {
	return agentDefs?.reportContextUsage ?? true;
}

/**
 * Budgets for one child, or undefined when the agent set none. Both fields are
 * opt-in: an agent that configures neither runs unbounded, which is the
 * default for every agent.
 */
function resolveSubagentTimeoutBudget(
	source: SubagentTimeoutSource | null | undefined,
): SubagentTimeoutBudget | undefined {
	const timeoutSeconds = source?.timeout;
	const idleTimeoutSeconds = source?.idleTimeout;

	if (!timeoutSeconds && !idleTimeoutSeconds) return undefined;

	const budget: SubagentTimeoutBudget = {};

	if (timeoutSeconds) budget.timeoutSeconds = timeoutSeconds;

	if (idleTimeoutSeconds) budget.idleTimeoutSeconds = idleTimeoutSeconds;

	return budget;
}

/**
 * Anything carrying the timeout frontmatter: an agent definition at launch, or
 * persisted launch metadata when a session is resumed.
 */
export type SubagentTimeoutSource = Pick<
	AgentDefaults,
	"timeout" | "idleTimeout" | "timeoutWarnThreshold" | "onTimeout"
>;

/**
 * Timeout state a launched child carries. Empty for an unbounded child, so an
 * agent with no budget stays exactly as it was before this field existed.
 */
export function resolveSubagentTimeoutState(
	source: SubagentTimeoutSource | null | undefined,
): Pick<RunningSubagent, "timeoutBudget" | "timeoutBlocksResume" | "timeoutWarnThreshold"> {
	const timeoutBudget = resolveSubagentTimeoutBudget(source);

	if (!timeoutBudget) return {};

	const state: ReturnType<typeof resolveSubagentTimeoutState> = { timeoutBudget };

	applyTimeoutWarnThreshold(state, source);
	applyTimeoutResumePolicy(state, source);

	return state;
}

/** The warn threshold is advisory: it rides along only when it parses. */
function applyTimeoutWarnThreshold(
	state: Pick<RunningSubagent, "timeoutBudget" | "timeoutBlocksResume" | "timeoutWarnThreshold">,
	source: SubagentTimeoutSource | null | undefined,
): void {
	const timeoutWarnThreshold = parseTimeoutWarnThreshold(source?.timeoutWarnThreshold);

	if (timeoutWarnThreshold !== null) state.timeoutWarnThreshold = timeoutWarnThreshold;
}

/** The agent's `on-timeout` policy can refuse a resume after a budget kill. */
function applyTimeoutResumePolicy(
	state: Pick<RunningSubagent, "timeoutBudget" | "timeoutBlocksResume" | "timeoutWarnThreshold">,
	source: SubagentTimeoutSource | null | undefined,
): void {
	if (source?.onTimeout === "block-resume") state.timeoutBlocksResume = true;
}

/**
 * A no-session child normally uses Pi's in-memory mode. A strict wrap-up needs
 * the transcript after the parent kills the first process, so persist only to
 * the existing temporary path and delete it when the run finally completes.
 */
export function shouldPersistNoSessionForTimeoutWrapUp(source: SubagentTimeoutSource | null | undefined): boolean {
	return resolveSubagentTimeoutState(source).timeoutWarnThreshold !== undefined;
}

export function resolveSubagentParentClosePolicy(agentDefs: AgentDefaults | null): ParentClosePolicy {
	return agentDefs?.parentClosePolicy ?? "terminate";
}

function isSchemeLikePath(value: string): boolean {
	return /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value) && !/^[a-zA-Z]:[\\/]/.test(value);
}

function resolveSubagentExtensionSource(source: string, baseDir: string): string {
	const trimmed = source.trim();

	if (!trimmed) return trimmed;

	if (isSchemeLikePath(trimmed)) return trimmed;

	if (trimmed === "~") return homedir();

	if (trimmed.startsWith("~/")) return join(homedir(), trimmed.slice(2));

	if (trimmed.startsWith("~\\")) return join(homedir(), trimmed.slice(2));

	return resolve(baseDir, trimmed);
}

export function resolveSubagentExtensions(agentDefs: AgentDefaults | null): string[] | undefined {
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

/** Agent frontmatter can forbid callers from overriding the configured model/thinking. */
function applyModelOverrideLimits(
	enforced: SubagentParamsInput,
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
): void {
	if (agentDefs?.allowModelOverride === false) return;

	if (params.model) enforced.model = params.model;

	if (params.thinking) enforced.thinking = params.thinking;
}

/**
 * forcedCwd/launchEnv are internal runtime-only overrides: the model-facing
 * tool path strips them from caller input (getRequestedChildren), so
 * preserving them here only carries trusted internal launches through.
 */
function applyRuntimeLaunchOverrides(enforced: SubagentParamsInput, params: SubagentParamsInput): void {
	if (params.forcedCwd) enforced.forcedCwd = params.forcedCwd;

	if (params.launchEnv) enforced.launchEnv = params.launchEnv;
}

export function enforceAgentFrontmatter(
	params: SubagentParamsInput,
	agentDefs: AgentDefaults | null,
): SubagentParamsInput {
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
