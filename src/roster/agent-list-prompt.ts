import type { AgentListEntry } from "./agent-list.ts";
import { commaSeparated } from "../agents/frontmatter.ts";
import { buildModelRef, type IsKnownModel } from "../agents/model-refs.ts";
import type { RosterLabel } from "../agents/roster-section.ts";
import { finalContextWarningThreshold } from "../child/context-reminders.ts";
import { formatTimeoutSeconds } from "../child-run/timeout/timeout-messages.ts";
import { parseContextWarnStep, parseContextWarnThreshold } from "../launch-contract/child-launch-env.ts";
import { resolveSubagentAutoExit } from "../launch/policy.ts";
import {
	EXEC_COMMAND_TOOL_NAME,
	SUBAGENT_MESSAGE_TOOL_NAME,
	SUBAGENT_TOOL_NAME,
	SUBAGENT_WAIT_ANSWER_TOOL_NAME,
} from "../tools/tool-names.ts";
import { resolveVerifierCandidateCount } from "../agents/verifier-candidates.ts";

export interface AgentListRenderOptions {
	awaitAllLaunches?: boolean;
	awaitVerifierLaunches?: boolean;
	messaging?: boolean;
	backgroundCommand?: boolean;
	isKnownModel?: IsKnownModel;
}

const LABEL_RULES: Record<RosterLabel, string> = {
	wait_here: "the call waits until the subagent finishes.",
	later_message: "the call returns before the work is done; do not invent its findings.",
	visible_terminal: "a human can watch or type into the subagent.",
	hidden_process: "no terminal opens.",
	fresh_chat_needs_full_brief:
		"write a self-contained task with objective, scope, files, constraints, and expected output.",
	copy_of_this_chat:
		"the subagent starts from this conversation; give scope, boundary, and expected output, not the background again.",
	exits_automatically: "the subagent closes itself when its task is done.",
	human_or_agent_must_finish: "the session stays open until the human or the subagent ends it.",
	own_worktree:
		"the subagent edits its own Git worktree; its result says how to bring its changes over, committed or not.",
};

const BEHAVIOR_FIELDS = ["tool_return", "runs_as", "context", "completion"] as const;

type Behavior = Record<(typeof BEHAVIOR_FIELDS)[number], RosterLabel>;

type SharedBehavior = Partial<Behavior>;

const SPLIT_THINKING_LABEL = "thinking=";

const ANY_MODEL_REF = "any model ref";

interface ListedAgent {
	entry: AgentListEntry;
	behavior: Behavior;
	defaultModel: string | undefined;
	acceptsAnyModel: boolean;
	contextWarnPercent: number | undefined;
	messagingSummary: string | undefined;
}

function behaviorOf(entry: AgentListEntry, options: AgentListRenderOptions) {
	const awaitAll = options.awaitAllLaunches === true;

	const awaited =
		awaitAll || entry.async === false || (options.awaitVerifierLaunches === true && entry.llmAsVerifier === true);

	const exits = awaitAll || resolveSubagentAutoExit(entry, entry.backgroundLaunch ? "background" : "interactive");

	return {
		tool_return: awaited ? "wait_here" : "later_message",
		runs_as: entry.backgroundLaunch ? "hidden_process" : "visible_terminal",
		context: entry.sessionMode === "fork" ? "copy_of_this_chat" : "fresh_chat_needs_full_brief",
		completion: exits ? "exits_automatically" : "human_or_agent_must_finish",
	} satisfies Behavior;
}

function defaultModelOf(entry: AgentListEntry, isKnownModel: IsKnownModel | undefined) {
	const ref = buildModelRef(entry.model, entry.thinking, isKnownModel);
	const model = entry.model?.trim();

	if (!ref || ref === model || !isKnownModel?.(ref)) return ref;

	return `${model} ${SPLIT_THINKING_LABEL}${entry.thinking?.trim()}`;
}

function contextWarnPercentOf(entry: AgentListEntry) {
	if (entry.contextWarnThreshold === undefined) return undefined;
	const percent = parseContextWarnThreshold(entry.contextWarnThreshold);

	if (percent === null) return undefined;
	const step = parseContextWarnStep(entry.contextWarnStep);

	return finalContextWarningThreshold(percent, step) === undefined ? undefined : percent;
}

function listedAgent(entry: AgentListEntry, options: AgentListRenderOptions) {
	return {
		entry,
		behavior: behaviorOf(entry, options),
		defaultModel: defaultModelOf(entry, options.isKnownModel),
		acceptsAnyModel: entry.allowModelOverride !== false && commaSeparated(entry.allowedModels).length === 0,
		contextWarnPercent: contextWarnPercentOf(entry),
		messagingSummary: options.messaging === true ? entry.messagingSummary : undefined,
	} satisfies ListedAgent;
}

function renderModelsLine({ entry, defaultModel, acceptsAnyModel }: ListedAgent) {
	if (entry.allowModelOverride === false) {
		return defaultModel ? `  models: ${defaultModel} (default; no overrides)` : undefined;
	}

	const others = acceptsAnyModel
		? [ANY_MODEL_REF]
		: [...new Set(commaSeparated(entry.allowedModels))].filter((ref) => ref !== defaultModel);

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

function renderVerifiedFanOutLine(entry: AgentListEntry) {
	if (entry.llmAsVerifier !== true) return undefined;

	try {
		return `  llm-as-a-verifier: true (${resolveVerifierCandidateCount(entry.llmAsVerifierCandidates)} attempts)`;
	} catch (error) {
		return `  llm-as-a-verifier: true (${error instanceof Error ? error.message : String(error)})`;
	}
}

function renderLimitsLine({ entry, contextWarnPercent }: ListedAgent) {
	const limits = [
		entry.timeout !== undefined ? `timeout ${formatTimeoutSeconds(entry.timeout)}` : undefined,
		entry.idleTimeout !== undefined ? `idle-timeout ${formatTimeoutSeconds(entry.idleTimeout)}` : undefined,
		contextWarnPercent !== undefined ? `context-warn ${contextWarnPercent}%` : undefined,
		entry.reportContextUsage === false ? "report-context-usage false" : undefined,
	].filter((limit): limit is string => limit !== undefined);

	return limits.length > 0 ? `  limits: ${limits.join(", ")}` : undefined;
}

function mostCommon(labels: RosterLabel[]) {
	const countOf = (label: RosterLabel) => labels.filter((other) => other === label).length;

	return labels.toSorted((a, b) => countOf(b) - countOf(a)).at(0);
}

function getSharedBehavior(agents: ListedAgent[]) {
	const shared: SharedBehavior = {};

	if (agents.length < 2) return shared;

	for (const field of BEHAVIOR_FIELDS) shared[field] = mostCommon(agents.map(({ behavior }) => behavior[field]));

	return shared;
}

function renderSharedBehaviorLine(shared: SharedBehavior) {
	const labels = BEHAVIOR_FIELDS.flatMap((field) => shared[field] ?? []);

	return labels.length > 0
		? `Shared behavior: ${labels.join(", ")}. An entry's behavior line names only what differs.`
		: undefined;
}

function renderBehaviorLine({ entry, behavior }: ListedAgent, shared: SharedBehavior) {
	const labels: RosterLabel[] = BEHAVIOR_FIELDS.flatMap((field) =>
		behavior[field] === shared[field] ? [] : [behavior[field]],
	);

	if (entry.ownWorktree) labels.push("own_worktree");

	return labels.length > 0 ? `  behavior: ${labels.join(", ")}` : undefined;
}

function renderAgent(agent: ListedAgent, shared: SharedBehavior) {
	const { entry, messagingSummary } = agent;

	return [
		`- \`${entry.name}\`: ${entry.description}`,
		renderBehaviorLine(agent, shared),
		renderModelsLine(agent),
		renderSpawningLine(entry),
		renderVerifiedFanOutLine(entry),
		renderLimitsLine(agent),
		messagingSummary === undefined ? undefined : `  messaging: ${messagingSummary}`,
	]
		.filter(Boolean)
		.join("\n");
}

function renderAgents(agents: ListedAgent[]) {
	if (agents.length === 0) return ["No agents can be launched in this session."];

	const shared = getSharedBehavior(agents);
	const sharedLine = renderSharedBehaviorLine(shared);

	return [...(sharedLine ? [sharedLine] : []), ...agents.map((agent) => renderAgent(agent, shared))];
}

function renderOptionalRule(enabled: boolean, rule: string) {
	return enabled ? [rule] : [];
}

function renderLabelRules(agents: ListedAgent[], awaitAllLaunches: boolean) {
	const shown = new Set<string>(agents.flatMap(({ behavior }) => Object.values(behavior)));

	if (agents.some(({ entry }) => entry.ownWorktree)) shown.add("own_worktree");

	return Object.entries(LABEL_RULES).flatMap(([label, rule]) => {
		if (!shown.has(label)) return [];

		return label === "wait_here" && awaitAllLaunches
			? [`- ${label}: ${rule} In this session every launch waits, so read the report in the tool result and continue.`]
			: [`- ${label}: ${rule}`];
	});
}

function renderQuestionRules(agents: ListedAgent[], options: AgentListRenderOptions) {
	const hidden = agents.filter(({ behavior }) => behavior.runs_as === "hidden_process");

	const canAsk =
		options.messaging === true &&
		hidden.some(({ entry, behavior }) => behavior.tool_return === "later_message" && entry.asksParent);

	if (!canAsk) return [];
	const cannotAsk = hidden.flatMap(({ entry }) => (entry.asksParent ? [] : [`\`${entry.name}\``]));

	return [
		`- For a back-and-forth with a hidden_process subagent while it runs, brief it to ask each step with ${SUBAGENT_MESSAGE_TOOL_NAME} kind question and wait with ${SUBAGENT_WAIT_ANSWER_TOOL_NAME}; answer with reply_to. A resume per turn restarts it.` +
			(cannotAsk.length > 0 ? ` These agents cannot ask you: ${cannotAsk.join(", ")}.` : ""),
		...renderOptionalRule(
			options.backgroundCommand === true,
			`- A subagent's message reaches you only after your whole tool batch returns. While a subagent that can ask you runs, start a command expected to take over a minute with ${EXEC_COMMAND_TOOL_NAME}, do only independent work meanwhile, and rely on its result only after its exit message (exit status and log) arrives.`,
		),
	];
}

function renderModelRules(agents: ListedAgent[]) {
	return [
		...renderOptionalRule(
			agents.some(({ entry, defaultModel }) => defaultModel !== undefined || entry.allowModelOverride !== false),
			"- models: the ref marked (default) runs when model and thinking are omitted. Copy a listed ref whole into `model`, including any `:thinking` suffix; never use an unlisted one." +
				(agents.some(({ acceptsAnyModel }) => acceptsAnyModel) ? " `any model ref` accepts any available model." : "") +
				" An agent marked (default; no overrides), or with no models line, ignores model and thinking overrides.",
		),
		...renderOptionalRule(
			agents.some(({ defaultModel }) => defaultModel?.includes(` ${SPLIT_THINKING_LABEL}`)),
			"- A ref shown as `provider/model thinking=level` stays split: `provider/model` goes in `model`, `level` in `thinking`. Joined, it names a different model.",
		),
	];
}

function renderLimitsRules(agents: ListedAgent[]) {
	const hasTimeout = agents.some(({ entry }) => entry.timeout !== undefined);
	const hasIdleTimeout = agents.some(({ entry }) => entry.idleTimeout !== undefined);
	const contextWarned = agents.filter(({ contextWarnPercent }) => contextWarnPercent !== undefined);

	const parts = [
		hasTimeout ? "timeout stops the subagent when its whole run reaches that time" : undefined,
		hasIdleTimeout
			? "idle-timeout wakes it after that long without activity and stops it only if it no longer reacts"
			: undefined,
		contextWarned.length > 0
			? "context-warn makes it wrap up and report at that share of its context window, before compaction can lose its work (never resume a subagent that stopped this way: start a new one for the unfinished work)"
			: undefined,
		agents.some(({ entry }) => entry.reportContextUsage === false)
			? "report-context-usage false hides the token counts in its result but still reports an early stop"
			: undefined,
	].filter((part): part is string => part !== undefined);

	const sizing = hasTimeout || contextWarned.length > 0 ? " Size each task to fit." : "";

	return [
		...renderOptionalRule(parts.length > 0, `- limits: ${parts.join("; ")}.${sizing}`),
		...renderOptionalRule(
			contextWarned.some(({ behavior }) => behavior.context === "copy_of_this_chat"),
			"- A copy_of_this_chat agent with context-warn starts with this conversation already using part of its window, so it has less room for its own work.",
		),
	];
}

function renderRules(agents: ListedAgent[], options: AgentListRenderOptions) {
	return [
		`- Agent names are exact values for ${SUBAGENT_TOOL_NAME}.agent or children[].agent.`,
		"- Beside every skill you name in a task or message, write the full path of its SKILL.md from your skill list: the subagent may not have that skill and cannot find it by name.",
		...renderLabelRules(agents, options.awaitAllLaunches === true),
		...renderQuestionRules(agents, options),
		...renderOptionalRule(
			agents.some(({ messagingSummary }) => messagingSummary !== undefined),
			"- messaging: how messages with this subagent differ from the usual case, in which you and it can message each other and its siblings cannot. Siblings are the other subagents you launch from this list.",
		),
		...renderModelRules(agents),
		...renderLimitsRules(agents),
		...renderOptionalRule(
			agents.some(({ entry }) => entry.llmAsVerifier === true),
			"- `llm-as-a-verifier: true`: one launch runs several independent attempts and an LLM verifier picks the best; you receive exactly one result. Wait for it before you launch this agent again. It needs a Git repository with at least one commit, or the launch fails at once.",
		),
		"- If the user names an agent that is not listed, say it was not found and stop; do not suggest a different listed agent.",
	];
}

export function renderAgentListSection(entries: AgentListEntry[], options: AgentListRenderOptions = {}) {
	const agents = entries.map((entry) => listedAgent(entry, options));

	return [
		`You can launch these agents as subagents with the ${SUBAGENT_TOOL_NAME} tool. Each entry gives the exact agent name and how its subagent behaves.`,
		renderAgents(agents).join("\n\n"),
		"",
		"<rules>",
		...renderRules(agents, options),
		"</rules>",
	].join("\n");
}
