import type { ResolvedAgentDefinition } from "./definitions.ts";
import { getEffectiveAgentDefinitions } from "./definitions.ts";
import { buildModelRef, type IsKnownModel, parseAllowedModels } from "./model-refs.ts";
import { resolveSubagentWorktree } from "../launch/policy.ts";
import {
	canAskParent,
	DEFAULT_MESSAGE_RULE,
	type MemberFacts,
	parentFactsForChildren,
} from "../runtime/message-rules.ts";
import { formatTimeoutSeconds } from "../runtime/timeout-budget.ts";
import { resolveDenyTools } from "../tools/policy.ts";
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
	/** The child edits its own child worktree and hands back a branch: launches try a worktree, or llm-as-a-verifier attempts. */
	ownWorktree: boolean;
	/**
	 * A background child of this agent can ask this session a question and wait for the answer (`canAskParent`);
	 * never an `llm-as-a-verifier` agent, whose launches run attempts without messaging tools.
	 */
	asksParent: boolean;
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
		.map((agent) => toAgentListEntry(agent, resolveSessionMode, parentFactsForChildren()));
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
	parent: MemberFacts,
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
		ownWorktree: resolveSubagentWorktree(agent) || agent.llmAsVerifier === true,
		// The rules and denied tools its launch passes the child (`launchMessageRules`, `applySpawnEnvVars`). A verifier
		// launch runs attempts, which register neither messaging tool (`child-messaging.ts`).
		asksParent:
			agent.llmAsVerifier !== true &&
			canAskParent(agent.messageTo ?? DEFAULT_MESSAGE_RULE, [...resolveDenyTools(agent)], parent),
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
	 * The session awaits every launch (headless parent), so no subagent reports
	 * later regardless of its own `async` setting.
	 */
	awaitAllLaunches?: boolean;
	/** The session awaits `llm-as-a-verifier` launches (the durable turn does not hold for them). */
	awaitVerifierLaunches?: boolean;
	/**
	 * The session has `subagent_message` among its active tools, so it can answer a child's questions while the
	 * child runs; messaging off, the tool denied, or `message-to: none` leave it out.
	 */
	messaging?: boolean;
	/**
	 * The session has `background_command` among its active tools (ADR 0007); denied, or in orchestrator mode, the
	 * rule that names it is left out.
	 */
	backgroundCommand?: boolean;
	/** The parent's model registry, so a registered ID that ends with a thinking word keeps its separate thinking level. */
	isKnownModel?: IsKnownModel;
}

function getToolReturn(entry: AgentListEntry, options: AgentListRenderOptions): "wait_here" | "later_message" {
	const awaited =
		options.awaitAllLaunches === true ||
		entry.async === false ||
		(options.awaitVerifierLaunches === true && entry.llmAsVerifier === true);

	return awaited ? "wait_here" : "later_message";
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
	backAndForth: boolean;
	/** A back-and-forth is possible, and the parent can keep its tool calls short for it (`backgroundCommand`). */
	longCommands: boolean;
	/** The runs_as=hidden_process agents whose children cannot ask this session. */
	cannotAsk: string[];
	hasModelInfo: boolean;
	hasSplitDefaultModel: boolean;
	hasIdleTimeout: boolean;
	hasTimeLimits: boolean;
	hasContextWarn: boolean;
	hasForkedContextWarn: boolean;
	hasHiddenContextReport: boolean;
	hasVerifiedFanOut: boolean;
	hasOwnWorktree: boolean;
};

function getAgentListReminderFlags(entries: AgentListEntry[], options: AgentListRenderOptions): AgentListReminderFlags {
	const { isKnownModel } = options;

	// A child that can hold one: hidden, not awaited, able to ask, and a parent that can answer.
	const backAndForth =
		options.messaging === true &&
		entries.some(
			(entry) =>
				getRunsAs(entry) === "hidden_process" && getToolReturn(entry, options) === "later_message" && entry.asksParent,
		);

	return {
		backAndForth,
		cannotAsk: entries.flatMap((entry) =>
			getRunsAs(entry) === "hidden_process" && !entry.asksParent ? [entry.name] : [],
		),
		longCommands: backAndForth && options.backgroundCommand === true,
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
		hasOwnWorktree: entries.some((entry) => entry.ownWorktree),
	};
}

/** The fields that say how a launched subagent behaves. Every entry has a value for each. */
const BEHAVIOR_FIELDS = ["tool_return", "runs_as", "context", "completion"] as const;

type BehaviorField = (typeof BEHAVIOR_FIELDS)[number];

type SharedBehavior = Partial<Record<BehaviorField, string>>;

function getBehavior(entry: AgentListEntry, options: AgentListRenderOptions): Record<BehaviorField, string> {
	return {
		tool_return: getToolReturn(entry, options),
		runs_as: getRunsAs(entry),
		context: getContext(entry),
		completion: getCompletion(entry),
	};
}

/**
 * The value that most entries have for each behavior field, so that the roster states it once. A tie goes to the
 * earlier entry. A roster of one entry shares nothing: its entry carries every field.
 */
function getSharedBehavior(entries: AgentListEntry[], options: AgentListRenderOptions): SharedBehavior {
	if (entries.length < 2) return {};
	const behaviors = entries.map((entry) => getBehavior(entry, options));
	const shared: SharedBehavior = {};

	for (const field of BEHAVIOR_FIELDS) {
		const counts = new Map<string, number>();

		for (const behavior of behaviors) counts.set(behavior[field], (counts.get(behavior[field]) ?? 0) + 1);
		// A Map iterates in insertion order and `>` keeps the first maximum, so the earlier entry wins a tie.
		let most: [string, number] | undefined;

		for (const count of counts) if (!most || count[1] > most[1]) most = count;

		if (most) shared[field] = most[0];
	}

	return shared;
}

function renderSharedBehaviorLine(shared: SharedBehavior): string | undefined {
	const values = BEHAVIOR_FIELDS.flatMap((field) => (shared[field] ? [`${field}: ${shared[field]}`] : []));

	return values.length > 0 ? `Unless an entry has its own line for a field: ${values.join(", ")}.` : undefined;
}

function renderAgentListEntry(entry: AgentListEntry, options: AgentListRenderOptions, shared: SharedBehavior): string {
	const behavior = getBehavior(entry, options);

	return [
		`- \`${entry.name}\`: ${entry.description}`,
		...BEHAVIOR_FIELDS.flatMap((field) =>
			behavior[field] === shared[field] ? [] : [`  ${field}: ${behavior[field]}`],
		),
		renderDefaultModelLine(entry, options.isKnownModel),
		renderModelsLine(entry, options.isKnownModel),
		...renderSpawningLines(entry),
		renderVerifiedFanOutLine(entry),
		entry.ownWorktree ? "  workspace: own_worktree" : undefined,
		...renderLimitLines(entry),
	]
		.filter(Boolean)
		.join("\n");
}

function renderAgentListEntries(entries: AgentListEntry[], options: AgentListRenderOptions): string[] {
	if (entries.length === 0) return ["No agents are spawnable in this session."];

	const shared = getSharedBehavior(entries, options);
	const sharedLine = renderSharedBehaviorLine(shared);

	return [...(sharedLine ? [sharedLine] : []), ...entries.map((entry) => renderAgentListEntry(entry, options, shared))];
}

function renderToolReturnRules(awaitAllLaunches: boolean): string[] {
	const waitRule = "- tool_return=wait_here: the call waits until the subagent finishes.";

	if (awaitAllLaunches) {
		return [`${waitRule} In this session every launch waits, so read the report in the tool result and continue.`];
	}

	return [
		waitRule,
		"- tool_return=later_message: the call returns before the work is done; do not invent its findings.",
	];
}

function renderOptionalRule(enabled: boolean, rule: string): string[] {
	return enabled ? [rule] : [];
}

function renderAgentListRules(flags: AgentListReminderFlags, awaitAllLaunches: boolean): string[] {
	return [
		"- Agent names are exact values for subagent.agent or children[].agent.",
		...renderToolReturnRules(awaitAllLaunches),
		"- runs_as=visible_terminal: a human can watch or type into the subagent. runs_as=hidden_process: no terminal opens.",
		"- context=fresh_chat_needs_full_brief: write a self-contained task with objective, scope, files, constraints, and expected output.",
		"- context=copy_of_this_chat: the subagent starts from this conversation; give scope, boundary, and expected output, not the background again.",
		"- completion=exits_automatically: the subagent closes itself when its task is done. completion=human_or_agent_must_finish: the session stays open until the human or the subagent ends it.",
		// A parent that awaits a launch declines the child's questions (`question-intake.ts`), an interactive child has
		// no subagent_wait_answer, and an agent whose children cannot ask is named (`canAskParent`). The benchmark
		// behind it is described at `subagent_message`'s own line.
		...renderOptionalRule(
			flags.backAndForth,
			"- For a back-and-forth with a runs_as=hidden_process subagent while it runs, brief it to ask each step with subagent_message kind question and wait with subagent_wait_answer; answer with reply_to. A resume per turn restarts it." +
				(flags.cannotAsk.length > 0
					? ` These agents cannot ask you: ${flags.cannotAsk.map((name) => `\`${name}\``).join(", ")}.`
					: ""),
		),
		// Pi delivers a child's message only after the whole tool batch returns (ADR 0007); the wording was reviewed for
		// its incentives: no backgrounding of short commands, no success claim before the exit message.
		...renderOptionalRule(
			flags.longCommands,
			"- A subagent's message reaches you only after your whole tool batch returns. While a subagent that can ask you runs, start a command expected to take over a minute with background_command, do only independent work meanwhile, and rely on its result only after its exit message (exit status and log) arrives.",
		),
		...renderOptionalRule(
			flags.hasModelInfo,
			"- `default_model:` runs when model/thinking are omitted. `models:` lists accepted overrides; `models: any model ref` accepts any available model; an agent with no `models:` line ignores model and thinking overrides. Copy a listed ref whole into `model`, including any `:thinking` suffix. With an explicit list, never use an unlisted model.",
		),
		...renderOptionalRule(
			flags.hasSplitDefaultModel,
			"- A ref shown as `provider/model thinking=level` stays split: `provider/model` goes in `model`, `level` in `thinking`. Joined, it names a different model.",
		),
		...renderOptionalRule(
			flags.hasTimeLimits,
			"- `timeout: X` stops the subagent when its whole run reaches X; `idle-timeout: X` stops it after X without output." +
				(flags.hasIdleTimeout ? " A steer you send is not its output." : "") +
				" A stop is not a failure: the result holds the partial work or says there was no output. Read the result for the next step.",
		),
		...renderOptionalRule(
			flags.hasContextWarn,
			"- `context-warn: Y%` makes the subagent wrap up and report before its own context window fills, so compaction does not lose its work. A result that says it stopped early holds that saved report. Do not resume a subagent that stopped this way; start a new one for the unfinished work.",
		),
		...renderOptionalRule(
			flags.hasForkedContextWarn,
			"- A `copy_of_this_chat` agent with `context-warn` starts with this conversation already using part of its window, so it has less room for its own work.",
		),
		...renderOptionalRule(
			flags.hasHiddenContextReport,
			"- `report-context-usage: false` hides the token counts in the result; an early stop is still reported.",
		),
		...renderOptionalRule(
			flags.hasVerifiedFanOut,
			"- `llm-as-a-verifier: true`: one launch runs several independent attempts and an LLM verifier picks the best; you receive exactly one result. Wait for it before you launch this agent again. It needs a Git repository with at least one commit, or the launch fails at once.",
		),
		...renderOptionalRule(
			flags.hasOwnWorktree,
			"- workspace=own_worktree: the subagent edits its own Git worktree, not your checkout. Its changes reach your checkout only when you, or an agent without this line, run the command in the `## Worktree handoff` block of its result. If no worktree could be made, the launch result says so.",
		),
		"- If the user names an agent that is not listed, say it was not found and stop; do not suggest a different listed agent.",
	];
}

export function renderAgentListReminder(entries: AgentListEntry[], options: AgentListRenderOptions = {}): string {
	const awaitAllLaunches = options.awaitAllLaunches === true;
	const flags = getAgentListReminderFlags(entries, options);
	const agentLines = renderAgentListEntries(entries, options);

	const body = [
		"You can launch these agents as subagents with the subagent tool. Each entry gives the exact agent name and how its subagent behaves.",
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
			ownWorktree: entry.ownWorktree,
			asksParent: entry.asksParent,
			visibleTo: entry.visibleTo,
		})),
	);
}
