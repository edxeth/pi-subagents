import type { ResolvedAgentDefinition } from "./definitions.ts";
import { getEffectiveAgentDefinitions } from "./definitions.ts";
import { buildModelRef, type IsKnownModel, parseAllowedModels } from "./model-refs.ts";
import { formatTimeoutSeconds } from "../runtime/timeout-budget.ts";
import { resolveVerifierCandidateCount } from "../vf/criteria.ts";
import {
	getContextReminderThresholds,
	parseContextWarnStep,
	parseContextWarnThreshold,
} from "../tools/context-reminders.ts";

type SubagentSessionMode = "standalone" | "lineage-only" | "fork";

export interface AgentListEntry {
	name: string;
	source: "project" | "global";
	mode?: "interactive" | "background";
	sessionMode: SubagentSessionMode;
	async?: boolean;
	autoExit?: boolean;
	description?: string;
	model?: string;
	thinking?: string;
	allowedModels?: string;
	allowModelOverride?: boolean;
	spawning: true | string[] | false;
	spawnDepth?: number;
	spawnWidth?: number;
	timeout?: number;
	idleTimeout?: number;
	/** `llm-as-a-verifier` marker: launches fan out to ranked candidates. */
	llmAsVerifier?: boolean;
	/** Explicit `llm-as-a-verifier-candidates` count, when set. */
	llmAsVerifierCandidates?: number;
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;
	visibleTo: string[];
}

export interface AgentListOptions {
	callerAgent: string | null;
	callerSpawnable: string[] | true;
}

export type ResolveSubagentSessionMode = (agent: ResolvedAgentDefinition) => SubagentSessionMode;

export function getAgentListEntries(
	baseCwd: string,
	resolveSessionMode: ResolveSubagentSessionMode,
	options: AgentListOptions = { callerAgent: null, callerSpawnable: true },
): AgentListEntry[] {
	return getEffectiveAgentDefinitions(baseCwd)
		.filter((agent) => agent.description?.trim())
		.filter(
			(agent) =>
				(options.callerAgent === null ||
					options.callerSpawnable === true ||
					options.callerSpawnable.includes(agent.name)) &&
				(agent.visibleTo?.includes("all") ||
					(options.callerAgent === null
						? agent.visibleTo?.includes("root")
						: options.callerAgent !== "root" && agent.visibleTo?.includes(options.callerAgent))),
		)
		.map((agent) => toAgentListEntry(agent, resolveSessionMode));
}

/**
 * Assign an optional field only when a value was decided, so the key stays
 * absent rather than present-with-undefined (serialization and readers rely on absence).
 */
function setOptionalField<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined): void {
	if (value !== undefined) target[key] = value;
}

/** Absent limit fields stay absent from the entry; they are not set to undefined. */
function toAgentListEntry(
	agent: ResolvedAgentDefinition,
	resolveSessionMode: ResolveSubagentSessionMode,
): AgentListEntry {
	const entry: Omit<AgentListEntry, "visibleTo"> = {
		name: agent.name,
		source: agent.source,
		mode: agent.mode,
		sessionMode: resolveSessionMode(agent),
		async: agent.async,
		autoExit: agent.autoExit,
		description: agent.description,
		model: agent.model,
		thinking: agent.thinking,
		allowedModels: agent.allowedModels,
		allowModelOverride: agent.allowModelOverride,
		spawning: agent.spawning ?? false,
	};

	setOptionalField(entry, "spawnDepth", agent.spawnDepth);
	setOptionalField(entry, "spawnWidth", agent.spawnWidth);
	setOptionalField(entry, "timeout", agent.timeout);
	setOptionalField(entry, "idleTimeout", agent.idleTimeout);
	setOptionalField(entry, "llmAsVerifier", agent.llmAsVerifier);
	setOptionalField(entry, "llmAsVerifierCandidates", agent.llmAsVerifierCandidates);
	setOptionalField(entry, "contextWarnThreshold", agent.contextWarnThreshold);
	setOptionalField(entry, "contextWarnStep", agent.contextWarnStep);
	setOptionalField(entry, "reportContextUsage", agent.reportContextUsage);

	return { ...entry, visibleTo: agent.visibleTo ?? ["all"] };
}

/** Controls how launch timing is described in the agent roster. */
export interface AgentListRenderOptions {
	/**
	 * The session awaits every launch (headless parent), so no helper reports
	 * later regardless of its own `async` setting.
	 */
	awaitAllLaunches?: boolean;
	/** The parent's model registry, so a registered ID that ends with a thinking word keeps its separate thinking level. */
	isKnownModel?: IsKnownModel;
}

function getToolReturn(entry: AgentListEntry, awaitAllLaunches: boolean): "wait_here" | "later_message" {
	return awaitAllLaunches || entry.async === false ? "wait_here" : "later_message";
}

function getRunsAs(entry: AgentListEntry): "visible_terminal" | "hidden_process" {
	return entry.mode === "background" ? "hidden_process" : "visible_terminal";
}

function getContext(entry: AgentListEntry): "fresh_chat_needs_full_brief" | "copy_of_this_chat" {
	return entry.sessionMode === "fork" ? "copy_of_this_chat" : "fresh_chat_needs_full_brief";
}

function getCompletion(entry: AgentListEntry): "exits_automatically" | "human_or_agent_must_finish" {
	if (entry.autoExit === true) return "exits_automatically";

	if (entry.autoExit === false) return "human_or_agent_must_finish";

	// Undefined `auto-exit` resolves to manual lifecycle at launch: interactive
	// children are told to stay open for the operator and never receive
	// `subagent_done`, so their result only arrives once a human (or
	// subagent_kill) closes the pane. Background children must call
	// `subagent_done` themselves and keep the exits_automatically contract.
	return entry.mode === "background" ? "exits_automatically" : "human_or_agent_must_finish";
}

/** Marks a roster default whose model and thinking level must stay in separate launch fields. */
const SPLIT_THINKING_LABEL = "thinking=";

/**
 * The agent default as the roster shows it: normally the joined ref. When the
 * joined text is the ID of a different registered model (`engine` at `high`
 * versus a model whose ID is `engine:high`), copying it would select that
 * model, so the roster shows the model and its thinking level apart.
 */
function rosterDefaultModel(entry: AgentListEntry, isKnownModel: IsKnownModel | undefined): string | undefined {
	const ref = buildModelRef(entry.model, entry.thinking, isKnownModel);
	const model = entry.model?.trim();

	if (!ref || ref === model || !isKnownModel?.(ref)) return ref;

	return `${model} ${SPLIT_THINKING_LABEL}${entry.thinking?.trim()}`;
}

function renderDefaultModelLine(entry: AgentListEntry, isKnownModel: IsKnownModel | undefined): string | undefined {
	const ref = rosterDefaultModel(entry, isKnownModel);

	return ref ? `  default_model: ${ref}` : undefined;
}

function renderModelsLine(entry: AgentListEntry, isKnownModel: IsKnownModel | undefined): string | undefined {
	if (entry.allowModelOverride === false) return undefined;
	const allowed = parseAllowedModels(entry.allowedModels);

	if (allowed.length === 0) return "  models: any model ref";
	const defaultModel = rosterDefaultModel(entry, isKnownModel);
	const choices = [...new Set([defaultModel, ...allowed].filter((ref): ref is string => !!ref))];

	return `  models: ${choices.join(" | ")}`;
}

function renderSpawningLines(entry: AgentListEntry): string[] {
	if (entry.spawning === false || (Array.isArray(entry.spawning) && entry.spawning.length === 0)) return [];

	return [
		`  spawning: ${entry.spawning === true ? "true" : entry.spawning.join(", ")}`,
		...(entry.spawnDepth !== undefined ? [`  spawn-depth: ${entry.spawnDepth}`] : []),
		...(entry.spawnWidth !== undefined ? [`  spawn-width: ${entry.spawnWidth}`] : []),
	];
}

/**
 * The starting percentage of a schedule that reaches the final "stop" stage,
 * or undefined when the policy is off or the schedule collapsed to fewer than
 * three distinct thresholds — a collapsed schedule warns the child but never
 * instructs it to stop, so no parent-facing stop behavior exists.
 */
function getContextWarnPercent(entry: AgentListEntry): number | undefined {
	if (entry.contextWarnThreshold === undefined) return undefined;
	const percent = parseContextWarnThreshold(entry.contextWarnThreshold);

	if (percent === null) return undefined;
	const step = parseContextWarnStep(entry.contextWarnStep);

	return getContextReminderThresholds(percent, step).length === 3 ? percent : undefined;
}

function renderVerifiedFanOutLine(entry: AgentListEntry): string | undefined {
	if (entry.llmAsVerifier !== true) return undefined;

	// Resolved N: explicit field > PI_SUBAGENT_LLM_VERIFIER_CANDIDATES > 3.
	// The roster is advisory, so a bad env value surfaces inline here; the
	// same error fails the actual launch closed at pre-flight.
	try {
		return `  llm-as-a-verifier: true (${resolveVerifierCandidateCount(entry.llmAsVerifierCandidates)} attempts)`;
	} catch (error) {
		return `  llm-as-a-verifier: true (${error instanceof Error ? error.message : String(error)})`;
	}
}

function renderLimitLines(entry: AgentListEntry): string[] {
	const contextWarnPercent = getContextWarnPercent(entry);

	return [
		entry.timeout !== undefined ? `  timeout: ${formatTimeoutSeconds(entry.timeout)}` : undefined,
		entry.idleTimeout !== undefined ? `  idle-timeout: ${formatTimeoutSeconds(entry.idleTimeout)}` : undefined,
		contextWarnPercent !== undefined ? `  context-warn: ${contextWarnPercent}%` : undefined,
		entry.reportContextUsage === false ? "  report-context-usage: false" : undefined,
	].filter((line): line is string => line !== undefined);
}

type AgentListReminderFlags = {
	hasModelInfo: boolean;
	hasSplitDefaultModel: boolean;
	hasIdleTimeout: boolean;
	hasTimeLimits: boolean;
	hasContextWarn: boolean;
	hasForkedContextWarn: boolean;
	hasHiddenContextReport: boolean;
	hasVerifiedFanOut: boolean;
};

function getAgentListReminderFlags(
	entries: AgentListEntry[],
	isKnownModel: IsKnownModel | undefined,
): AgentListReminderFlags {
	return {
		hasModelInfo: entries.some(
			(entry) => buildModelRef(entry.model, entry.thinking) || entry.allowModelOverride !== false,
		),
		hasSplitDefaultModel: entries.some((entry) =>
			rosterDefaultModel(entry, isKnownModel)?.includes(` ${SPLIT_THINKING_LABEL}`),
		),
		hasIdleTimeout: entries.some((entry) => entry.idleTimeout !== undefined),
		hasTimeLimits: entries.some((entry) => entry.timeout !== undefined || entry.idleTimeout !== undefined),
		hasContextWarn: entries.some((entry) => getContextWarnPercent(entry) !== undefined),
		hasForkedContextWarn: entries.some(
			(entry) => entry.sessionMode === "fork" && getContextWarnPercent(entry) !== undefined,
		),
		hasHiddenContextReport: entries.some((entry) => entry.reportContextUsage === false),
		hasVerifiedFanOut: entries.some((entry) => entry.llmAsVerifier === true),
	};
}

function renderAgentListEntry(entry: AgentListEntry, options: AgentListRenderOptions): string {
	return [
		`- \`${entry.name}\`: ${entry.description}`,
		`  tool_return: ${getToolReturn(entry, options.awaitAllLaunches === true)}`,
		`  runs_as: ${getRunsAs(entry)}`,
		`  context: ${getContext(entry)}`,
		`  completion: ${getCompletion(entry)}`,
		renderDefaultModelLine(entry, options.isKnownModel),
		renderModelsLine(entry, options.isKnownModel),
		...renderSpawningLines(entry),
		renderVerifiedFanOutLine(entry),
		...renderLimitLines(entry),
	]
		.filter(Boolean)
		.join("\n");
}

function renderAgentListEntries(entries: AgentListEntry[], options: AgentListRenderOptions): string[] {
	if (entries.length === 0) return ["No agents are spawnable in this session."];

	return entries.map((entry) => renderAgentListEntry(entry, options));
}

function renderToolReturnRules(awaitAllLaunches: boolean): string[] {
	const waitRule = "- tool_return=wait_here means the subagent tool call waits until the helper finishes.";

	if (awaitAllLaunches) {
		return [`${waitRule} In this session every launch waits, so read the report in the tool result and continue.`];
	}

	return [
		waitRule,
		"- tool_return=later_message means the tool call starts the helper and returns before the work is done; do not invent its findings.",
	];
}

function renderOptionalRule(enabled: boolean, rule: string): string[] {
	return enabled ? [rule] : [];
}

function renderAgentListRules(flags: AgentListReminderFlags, awaitAllLaunches: boolean): string[] {
	return [
		"- Agent names are exact values for subagent.agent or children[].agent.",
		...renderToolReturnRules(awaitAllLaunches),
		"- runs_as=visible_terminal means a human can watch or type into the helper session. runs_as=hidden_process means no visible terminal is opened.",
		"- context=fresh_chat_needs_full_brief means write a self-contained task with objective, files, constraints, and expected output.",
		"- context=copy_of_this_chat means the helper starts from this conversation; give scope, boundary, and expected output without repeating all background.",
		"- completion=exits_automatically means the helper should finish and close itself. completion=human_or_agent_must_finish means the session stays open until the human or helper explicitly completes it.",
		...renderOptionalRule(
			flags.hasModelInfo,
			"- `default_model:` runs when model/thinking are omitted. `models:` lists accepted overrides; `models: any model ref` accepts any available model. An agent with no `models:` line ignores model and thinking overrides. For a listed ref, copy it whole into `model`, including any `:thinking` suffix. Never use an unlisted model when an explicit list is present.",
		),
		...renderOptionalRule(
			flags.hasSplitDefaultModel,
			"- A ref listed as `provider/model thinking=level` must stay split: put `provider/model` in `model` and `level` in `thinking`. Joined, it names a different model.",
		),
		...renderOptionalRule(
			flags.hasTimeLimits,
			"- `timeout: X` stops this agent when its whole run reaches X. `idle-timeout: X` stops it when it makes no output for X." +
				(flags.hasIdleTimeout ? " A steer you send is not its output." : "") +
				" A stop is not a failure. The result holds the partial work, or it says that the agent made no output. Read the result text. It tells you what to do next.",
		),
		...renderOptionalRule(
			flags.hasContextWarn,
			"- `context-warn: Y%` makes this agent wrap up and report before its own context window fills, so its work is not lost to compaction. When a result says the agent stopped early, the stop saved the report. Do not resume an agent that stopped this way. Start a new agent for the unfinished work.",
		),
		...renderOptionalRule(
			flags.hasForkedContextWarn,
			"- A `copy_of_this_chat` agent with `context-warn` starts with this conversation already using part of its window, so it has less room for its own work.",
		),
		...renderOptionalRule(
			flags.hasHiddenContextReport,
			"- `report-context-usage: false` hides the token counts in the result. When this agent stops early, the result still reports it.",
		),
		...renderOptionalRule(
			flags.hasVerifiedFanOut,
			"- `llm-as-a-verifier: true` means one launch runs several independent attempts of the task and an LLM verifier picks the best one; you receive exactly one result. Wait for that result before you launch this agent again. It needs a clean Git tree — the launch fails immediately otherwise.",
		),
		"- If the user names an agent that is not listed, say it was not found and stop; do not suggest a different listed agent.",
	];
}

export function renderAgentListReminder(entries: AgentListEntry[], options: AgentListRenderOptions = {}): string {
	const awaitAllLaunches = options.awaitAllLaunches === true;
	const flags = getAgentListReminderFlags(entries, options.isKnownModel);
	const agentLines = renderAgentListEntries(entries, options);

	const body = [
		"You can launch separate helper agents with the subagent tool. Use this roster to choose exact agent names and to understand how each launched agent behaves.",
		"<subagent-roster>",
		agentLines.join("\n\n"),
		"</subagent-roster>",
		"<subagent-rules>",
		...renderAgentListRules(flags, awaitAllLaunches),
		"</subagent-rules>",
	].join("\n");

	return `<system-reminder>\n${body}\n</system-reminder>`;
}

export function getAgentListSignature(entries: AgentListEntry[]): string {
	return JSON.stringify(
		entries.map((entry) => ({
			name: entry.name,
			source: entry.source,
			mode: entry.mode,
			sessionMode: entry.sessionMode,
			async: entry.async,
			autoExit: entry.autoExit,
			description: entry.description,
			model: entry.model,
			thinking: entry.thinking,
			allowedModels: entry.allowedModels,
			allowModelOverride: entry.allowModelOverride,
			spawning: entry.spawning,
			spawnDepth: entry.spawnDepth,
			spawnWidth: entry.spawnWidth,
			timeout: entry.timeout,
			idleTimeout: entry.idleTimeout,
			llmAsVerifier: entry.llmAsVerifier,
			llmAsVerifierCandidates: entry.llmAsVerifierCandidates,
			contextWarn: entry.contextWarnThreshold !== undefined ? (getContextWarnPercent(entry) ?? null) : undefined,
			reportContextUsage: entry.reportContextUsage,
			visibleTo: entry.visibleTo,
		})),
	);
}
