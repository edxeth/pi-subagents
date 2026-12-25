import type { ResolvedAgentDefinition } from "./definitions.ts";
import { getEffectiveAgentDefinitions } from "./definitions.ts";
import { buildModelRef, type IsKnownModel, parseAllowedModels } from "./model-refs.ts";
import { isInteractiveAgent, resolveSubagentWorktree, shouldUseBackgroundLaunch } from "../launch/policy.ts";
import { isHerdrAppSetup } from "../mux/herdr-app-setup.ts";
import { describeRosterMessaging, type MessagingParty, rosterReader, type RosterReader } from "./roster-messaging.ts";
import { canAskParent, DEFAULT_MESSAGE_RULE } from "../messaging/message-rules.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";
import { formatTimeoutSeconds } from "../child-run/timeout/timeout-messages.ts";
import { launchForcesAutoExit, resolveDenyTools } from "../tools/policy.ts";
import { resolveVerifierCandidateCount } from "../vf/criteria.ts";
import { finalContextWarningThreshold } from "../child/context-reminders.ts";
import { parseContextWarnStep, parseContextWarnThreshold } from "../launch/child-launch-env.ts";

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
	llmAsVerifier?: boolean;
	llmAsVerifierCandidates?: number;
	contextWarnThreshold?: string;
	contextWarnStep?: string;
	reportContextUsage?: boolean;
	messagingSummary?: string;
	ownWorktree: boolean;
	backgroundLaunch: boolean;
	asksParent: boolean;
	visibleTo: string[];
}

export interface AgentListOptions {
	callerAgent: string | null;
	callerSpawnable: string[] | true;
	callerHasUI: boolean;
}

export type ResolveSubagentSessionMode = (agent: ResolvedAgentDefinition) => SubagentSessionMode;

export function getAgentListEntries(
	baseCwd: string,
	trustedProjectCwd: string | null,
	resolveSessionMode: ResolveSubagentSessionMode,
	options: AgentListOptions,
) {
	const listed = getEffectiveAgentDefinitions(baseCwd, { trustedProjectCwd })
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
		);

	const { offered, hiddenInteractive } = withoutPanelessInteractiveAgents(listed, options.callerHasUI);
	const reader = rosterReader();
	const peers = offered.map(messagingParty);

	return {
		entries: offered.map((agent) =>
			toAgentListEntry(agent, resolveSessionMode, { reader, peers }, options.callerHasUI),
		),
		hiddenInteractive,
	} satisfies AgentList;
}

export interface AgentList {
	entries: AgentListEntry[];
	hiddenInteractive: string[];
}

function withoutPanelessInteractiveAgents(listed: ResolvedAgentDefinition[], callerHasUI: boolean) {
	const interactive = callerHasUI ? listed.filter(isInteractiveAgent) : [];

	if (interactive.length === 0 || isHerdrAppSetup()) return { offered: listed, hiddenInteractive: [] };

	return {
		offered: listed.filter((agent) => !isInteractiveAgent(agent)),
		hiddenInteractive: interactive.map((agent) => agent.name),
	};
}

function messagingParty(agent: ResolvedAgentDefinition) {
	const messageTo = agent.messageTo ?? DEFAULT_MESSAGE_RULE;
	const verifier = agent.llmAsVerifier === true;

	return {
		agent: agent.name,
		messageTo,
		messageFrom: verifier ? "none" : (agent.messageFrom ?? DEFAULT_MESSAGE_RULE),
		sends: !verifier && messageTo !== "none" && !resolveDenyTools(agent).has(SUBAGENT_MESSAGE_TOOL_NAME),
	} satisfies MessagingParty;
}

interface RosterMessagingContext {
	reader: RosterReader;
	peers: readonly MessagingParty[];
}

function setOptionalField<T, K extends keyof T>(target: T, key: K, value: T[K] | undefined) {
	if (value !== undefined) target[key] = value;
}

function toAgentListEntry(
	agent: ResolvedAgentDefinition,
	resolveSessionMode: ResolveSubagentSessionMode,
	messaging: RosterMessagingContext,
	callerHasUI: boolean,
) {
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
		backgroundLaunch: shouldUseBackgroundLaunch({}, agent, callerHasUI),
		asksParent:
			agent.llmAsVerifier !== true &&
			canAskParent(agent.messageTo ?? DEFAULT_MESSAGE_RULE, [...resolveDenyTools(agent)], messaging.reader.asParent),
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
	setOptionalField(
		entry,
		"messagingSummary",
		describeRosterMessaging(messagingParty(agent), messaging.peers, messaging.reader),
	);

	return { ...entry, visibleTo: agent.visibleTo ?? ["all"] } satisfies AgentListEntry;
}

export interface AgentListRenderOptions {
	awaitAllLaunches?: boolean;
	awaitVerifierLaunches?: boolean;
	messaging?: boolean;
	backgroundCommand?: boolean;
	isKnownModel?: IsKnownModel;
}

function getToolReturn(entry: AgentListEntry, options: AgentListRenderOptions) {
	const awaited =
		options.awaitAllLaunches === true ||
		entry.async === false ||
		(options.awaitVerifierLaunches === true && entry.llmAsVerifier === true);

	return awaited ? "wait_here" : "later_message";
}

function getRunsAs(entry: AgentListEntry) {
	return entry.backgroundLaunch ? "hidden_process" : "visible_terminal";
}

function getContext(entry: AgentListEntry) {
	return entry.sessionMode === "fork" ? "copy_of_this_chat" : "fresh_chat_needs_full_brief";
}

function getCompletion(entry: AgentListEntry, options: AgentListRenderOptions) {
	return entry.autoExit === true || launchForcesAutoExit(entry.backgroundLaunch, options.awaitAllLaunches === true)
		? "exits_automatically"
		: "human_or_agent_must_finish";
}

const SPLIT_THINKING_LABEL = "thinking=";

const ANY_MODEL_REF = "any model ref";

function rosterDefaultModel(entry: AgentListEntry, isKnownModel: IsKnownModel | undefined) {
	const ref = buildModelRef(entry.model, entry.thinking, isKnownModel);
	const model = entry.model?.trim();

	if (!ref || ref === model || !isKnownModel?.(ref)) return ref;

	return `${model} ${SPLIT_THINKING_LABEL}${entry.thinking?.trim()}`;
}

function renderModelsLine(entry: AgentListEntry, isKnownModel: IsKnownModel | undefined) {
	const defaultModel = rosterDefaultModel(entry, isKnownModel);

	if (entry.allowModelOverride === false) {
		return defaultModel ? `  models: ${defaultModel} (default; no overrides)` : undefined;
	}

	const allowed = parseAllowedModels(entry.allowedModels);
	const others = allowed.length === 0 ? [ANY_MODEL_REF] : [...new Set(allowed)].filter((ref) => ref !== defaultModel);
	const choices = defaultModel ? [`${defaultModel} (default)`, ...others] : others;

	return `  models: ${choices.join(" | ")}`;
}

function renderSpawningLine(entry: AgentListEntry) {
	if (entry.spawning === false || (Array.isArray(entry.spawning) && entry.spawning.length === 0)) return undefined;

	const targets = entry.spawning === true ? "any agent" : entry.spawning.join(", ");

	const bounds = [
		entry.spawnDepth !== undefined
			? `${entry.spawnDepth} ${entry.spawnDepth === 1 ? "level" : "levels"} deep`
			: undefined,
		entry.spawnWidth !== undefined ? `${entry.spawnWidth} at a time` : undefined,
	].filter((bound): bound is string => bound !== undefined);

	return `  can launch: ${targets}${bounds.length > 0 ? ` (${bounds.join(", ")})` : ""}`;
}

function getContextWarnPercent(entry: AgentListEntry) {
	if (entry.contextWarnThreshold === undefined) return undefined;
	const percent = parseContextWarnThreshold(entry.contextWarnThreshold);

	if (percent === null) return undefined;
	const step = parseContextWarnStep(entry.contextWarnStep);

	return finalContextWarningThreshold(percent, step) === undefined ? undefined : percent;
}

function renderVerifiedFanOutLine(entry: AgentListEntry) {
	if (entry.llmAsVerifier !== true) return undefined;

	try {
		return `  llm-as-a-verifier: true (${resolveVerifierCandidateCount(entry.llmAsVerifierCandidates)} attempts)`;
	} catch (error) {
		return `  llm-as-a-verifier: true (${error instanceof Error ? error.message : String(error)})`;
	}
}

function renderLimitsLine(entry: AgentListEntry) {
	const contextWarnPercent = getContextWarnPercent(entry);

	const limits = [
		entry.timeout !== undefined ? `timeout ${formatTimeoutSeconds(entry.timeout)}` : undefined,
		entry.idleTimeout !== undefined ? `idle-timeout ${formatTimeoutSeconds(entry.idleTimeout)}` : undefined,
		contextWarnPercent !== undefined ? `context-warn ${contextWarnPercent}%` : undefined,
		entry.reportContextUsage === false ? "report-context-usage false" : undefined,
	].filter((limit): limit is string => limit !== undefined);

	return limits.length > 0 ? `  limits: ${limits.join(", ")}` : undefined;
}

function getMessagingSummary(entry: AgentListEntry, options: AgentListRenderOptions) {
	return options.messaging === true ? entry.messagingSummary : undefined;
}

function renderMessagingLine(entry: AgentListEntry, options: AgentListRenderOptions) {
	const summary = getMessagingSummary(entry, options);

	return summary === undefined ? undefined : `  messaging: ${summary}`;
}

const BEHAVIOR_FIELDS = ["tool_return", "runs_as", "context", "completion"] as const;

type BehaviorField = (typeof BEHAVIOR_FIELDS)[number];

type Behavior = Record<BehaviorField, string>;

type SharedBehavior = Partial<Behavior>;

const OWN_WORKTREE = "own_worktree";

function getBehavior(entry: AgentListEntry, options: AgentListRenderOptions) {
	return {
		tool_return: getToolReturn(entry, options),
		runs_as: getRunsAs(entry),
		context: getContext(entry),
		completion: getCompletion(entry, options),
	} satisfies Behavior;
}

type AgentListReminderFlags = {
	labels: Set<string>;
	backAndForth: boolean;
	longCommands: boolean;
	cannotAsk: string[];
	hasModelInfo: boolean;
	hasAnyModelRef: boolean;
	hasSplitDefaultModel: boolean;
	hasTimeout: boolean;
	hasIdleTimeout: boolean;
	hasContextWarn: boolean;
	hasForkedContextWarn: boolean;
	hasHiddenContextReport: boolean;
	hasVerifiedFanOut: boolean;
	hasMessagingLine: boolean;
};

function getAgentListReminderFlags(entries: AgentListEntry[], options: AgentListRenderOptions) {
	const { isKnownModel } = options;

	const backAndForth =
		options.messaging === true &&
		entries.some(
			(entry) =>
				getRunsAs(entry) === "hidden_process" && getToolReturn(entry, options) === "later_message" && entry.asksParent,
		);

	return {
		labels: new Set(
			entries.flatMap((entry) => [
				...Object.values(getBehavior(entry, options)),
				...(entry.ownWorktree ? [OWN_WORKTREE] : []),
			]),
		),
		backAndForth,
		cannotAsk: entries.flatMap((entry) =>
			getRunsAs(entry) === "hidden_process" && !entry.asksParent ? [entry.name] : [],
		),
		longCommands: backAndForth && options.backgroundCommand === true,
		hasModelInfo: entries.some(
			(entry) => buildModelRef(entry.model, entry.thinking) || entry.allowModelOverride !== false,
		),
		hasAnyModelRef: entries.some(
			(entry) => entry.allowModelOverride !== false && parseAllowedModels(entry.allowedModels).length === 0,
		),
		hasSplitDefaultModel: entries.some((entry) =>
			rosterDefaultModel(entry, isKnownModel)?.includes(` ${SPLIT_THINKING_LABEL}`),
		),
		hasTimeout: entries.some((entry) => entry.timeout !== undefined),
		hasIdleTimeout: entries.some((entry) => entry.idleTimeout !== undefined),
		hasContextWarn: entries.some((entry) => getContextWarnPercent(entry) !== undefined),
		hasForkedContextWarn: entries.some(
			(entry) => entry.sessionMode === "fork" && getContextWarnPercent(entry) !== undefined,
		),
		hasHiddenContextReport: entries.some((entry) => entry.reportContextUsage === false),
		hasVerifiedFanOut: entries.some((entry) => entry.llmAsVerifier === true),
		hasMessagingLine: entries.some((entry) => getMessagingSummary(entry, options) !== undefined),
	} satisfies AgentListReminderFlags;
}

function getSharedBehavior(entries: AgentListEntry[], options: AgentListRenderOptions) {
	if (entries.length < 2) return {};
	const behaviors = entries.map((entry) => getBehavior(entry, options));
	const shared: SharedBehavior = {};

	for (const field of BEHAVIOR_FIELDS) {
		const counts = new Map<string, number>();

		for (const behavior of behaviors) counts.set(behavior[field], (counts.get(behavior[field]) ?? 0) + 1);
		let most: [string, number] | undefined;

		for (const count of counts) if (!most || count[1] > most[1]) most = count;

		if (most) shared[field] = most[0];
	}

	return shared;
}

function renderSharedBehaviorLine(shared: SharedBehavior) {
	const labels = BEHAVIOR_FIELDS.flatMap((field) => shared[field] ?? []);

	return labels.length > 0
		? `Shared behavior: ${labels.join(", ")}. An entry's behavior line names only what differs.`
		: undefined;
}

function renderBehaviorLine(entry: AgentListEntry, options: AgentListRenderOptions, shared: SharedBehavior) {
	const behavior = getBehavior(entry, options);

	const labels = [
		...BEHAVIOR_FIELDS.flatMap((field) => (behavior[field] === shared[field] ? [] : [behavior[field]])),
		...(entry.ownWorktree ? [OWN_WORKTREE] : []),
	];

	return labels.length > 0 ? `  behavior: ${labels.join(", ")}` : undefined;
}

function renderAgentListEntry(entry: AgentListEntry, options: AgentListRenderOptions, shared: SharedBehavior) {
	return [
		`- \`${entry.name}\`: ${entry.description}`,
		renderBehaviorLine(entry, options, shared),
		renderModelsLine(entry, options.isKnownModel),
		renderSpawningLine(entry),
		renderVerifiedFanOutLine(entry),
		renderLimitsLine(entry),
		renderMessagingLine(entry, options),
	]
		.filter(Boolean)
		.join("\n");
}

function renderAgentListEntries(entries: AgentListEntry[], options: AgentListRenderOptions) {
	if (entries.length === 0) return ["No agents can be launched in this session."];

	const shared = getSharedBehavior(entries, options);
	const sharedLine = renderSharedBehaviorLine(shared);

	return [...(sharedLine ? [sharedLine] : []), ...entries.map((entry) => renderAgentListEntry(entry, options, shared))];
}

const LABEL_RULES: [label: string, rule: string][] = [
	["wait_here", "- wait_here: the call waits until the subagent finishes."],
	["later_message", "- later_message: the call returns before the work is done; do not invent its findings."],
	["visible_terminal", "- visible_terminal: a human can watch or type into the subagent."],
	["hidden_process", "- hidden_process: no terminal opens."],
	[
		"fresh_chat_needs_full_brief",
		"- fresh_chat_needs_full_brief: write a self-contained task with objective, scope, files, constraints, and expected output.",
	],
	[
		"copy_of_this_chat",
		"- copy_of_this_chat: the subagent starts from this conversation; give scope, boundary, and expected output, not the background again.",
	],
	["exits_automatically", "- exits_automatically: the subagent closes itself when its task is done."],
	[
		"human_or_agent_must_finish",
		"- human_or_agent_must_finish: the session stays open until the human or the subagent ends it.",
	],
	[
		OWN_WORKTREE,
		"- own_worktree: the subagent edits its own Git worktree; its result says how to bring its changes over, committed or not.",
	],
];

function renderLabelRules(labels: Set<string>, awaitAllLaunches: boolean) {
	return LABEL_RULES.flatMap(([label, rule]) => {
		if (!labels.has(label)) return [];

		return label === "wait_here" && awaitAllLaunches
			? [`${rule} In this session every launch waits, so read the report in the tool result and continue.`]
			: [rule];
	});
}

function renderOptionalRule(enabled: boolean, rule: string) {
	return enabled ? [rule] : [];
}

function renderModelsRule(flags: AgentListReminderFlags) {
	return (
		"- models: the ref marked (default) runs when model and thinking are omitted. Copy a listed ref whole into `model`, including any `:thinking` suffix; never use an unlisted one." +
		(flags.hasAnyModelRef ? " `any model ref` accepts any available model." : "") +
		" An agent marked (default; no overrides), or with no models line, ignores model and thinking overrides."
	);
}

function renderLimitsRule(flags: AgentListReminderFlags) {
	const parts = [
		flags.hasTimeout ? "timeout stops the subagent when its whole run reaches that time" : undefined,
		flags.hasIdleTimeout ? "idle-timeout stops it after that long without output of its own" : undefined,
		flags.hasContextWarn
			? "context-warn makes it wrap up and report at that share of its context window, before compaction can lose its work (never resume a subagent that stopped this way: start a new one for the unfinished work)"
			: undefined,
		flags.hasHiddenContextReport
			? "report-context-usage false hides the token counts in its result but still reports an early stop"
			: undefined,
	].filter((part): part is string => part !== undefined);

	if (parts.length === 0) return [];
	const sizing = flags.hasTimeout || flags.hasIdleTimeout || flags.hasContextWarn ? " Size each task to fit." : "";

	return [`- limits: ${parts.join("; ")}.${sizing}`];
}

function renderAgentListRules(flags: AgentListReminderFlags, awaitAllLaunches: boolean) {
	return [
		"- Agent names are exact values for subagent.agent or children[].agent.",
		...renderLabelRules(flags.labels, awaitAllLaunches),
		...renderOptionalRule(
			flags.backAndForth,
			"- For a back-and-forth with a hidden_process subagent while it runs, brief it to ask each step with subagent_message kind question and wait with subagent_wait_answer; answer with reply_to. A resume per turn restarts it." +
				(flags.cannotAsk.length > 0
					? ` These agents cannot ask you: ${flags.cannotAsk.map((name) => `\`${name}\``).join(", ")}.`
					: ""),
		),
		...renderOptionalRule(
			flags.longCommands,
			"- A subagent's message reaches you only after your whole tool batch returns. While a subagent that can ask you runs, start a command expected to take over a minute with exec_command, do only independent work meanwhile, and rely on its result only after its exit message (exit status and log) arrives.",
		),
		...renderOptionalRule(
			flags.hasMessagingLine,
			"- messaging: how messages with this subagent differ from the usual case, in which you and it can message each other and its siblings cannot. Siblings are the other subagents you launch from this list.",
		),
		...renderOptionalRule(flags.hasModelInfo, renderModelsRule(flags)),
		...renderOptionalRule(
			flags.hasSplitDefaultModel,
			"- A ref shown as `provider/model thinking=level` stays split: `provider/model` goes in `model`, `level` in `thinking`. Joined, it names a different model.",
		),
		...renderLimitsRule(flags),
		...renderOptionalRule(
			flags.hasForkedContextWarn,
			"- A copy_of_this_chat agent with context-warn starts with this conversation already using part of its window, so it has less room for its own work.",
		),
		...renderOptionalRule(
			flags.hasVerifiedFanOut,
			"- `llm-as-a-verifier: true`: one launch runs several independent attempts and an LLM verifier picks the best; you receive exactly one result. Wait for it before you launch this agent again. It needs a Git repository with at least one commit, or the launch fails at once.",
		),
		"- If the user names an agent that is not listed, say it was not found and stop; do not suggest a different listed agent.",
	];
}

export function renderAgentListSection(entries: AgentListEntry[], options: AgentListRenderOptions = {}) {
	const awaitAllLaunches = options.awaitAllLaunches === true;
	const flags = getAgentListReminderFlags(entries, options);
	const agentLines = renderAgentListEntries(entries, options);

	return [
		"You can launch these agents as subagents with the subagent tool. Each entry gives the exact agent name and how its subagent behaves.",
		agentLines.join("\n\n"),
		"",
		"<rules>",
		...renderAgentListRules(flags, awaitAllLaunches),
		"</rules>",
	].join("\n");
}
