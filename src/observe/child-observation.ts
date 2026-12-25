import { agentTag } from "../agents/agent-tag.ts";
import type {
	ChildInterrupt,
	ChildRunState,
	ChildRunningTool,
	ChildStateRead,
	ChildStateSnapshot,
} from "../child-state/child-state-sidecar.ts";
import {
	activeBranchLines,
	type HistoryEntryKind,
	type HistoryRead,
	nestedNumber,
} from "./history/session-history-index.ts";
import { isJsonObject, parseJson, readJsonString } from "../session/session-json.ts";
import { escapeControl } from "../text/document-pages.ts";
import { stuckSigns } from "../alerts/child-attention.ts";
import { jobDisplayRows, jobSummaryLines, runningJobs, runningJobsText } from "../jobs/log/child-jobs-view.ts";
import {
	type ObservationClock,
	type ObservedChild,
	type ProcessProbe,
	type StateHealth,
	stateHealth,
} from "./child-state-health.ts";
import { formatCountingElapsed, formatElapsed, formatElapsedSince as age } from "../text/elapsed-format.ts";
import { SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";
import { subagentStatusCall } from "./subagent-status-call.ts";
import { cut, displayCallFromText } from "./subagent-status-display-build.ts";
import type { DisplayRosterRow, StatusDisplay } from "./subagent-status-display.ts";

const NAME_CHARS = 40;

const ERROR_CHARS = 200;

const REPLY_CHARS = 200;

const INTERRUPT_ARGS_CHARS = 100;

const SLOW_BUILD_MS = 100;

const SLOW_BUILD_BYTES = 1024 * 1024;

const STATE_LABELS: Record<ChildRunState, string> = {
	starting: "starting",
	"waiting-model": "waiting for the model",
	streaming: "streaming a reply",
	tools: "running tools",
	idle: "idle",
	compacting: "compacting",
	reloading: "reloading",
	exited: "exited",
};

function identity(child: ObservedChild) {
	const agent = child.agent ? ` ${agentTag(cut(child.agent, NAME_CHARS))}` : "";
	const path = child.place?.path ? ` · ${child.place.path}` : "";

	return `${cut(child.name, NAME_CHARS)} [${child.id}]${agent}${path}`;
}

function flags(child: ObservedChild, health: StateHealth, now: number) {
	const list: string[] = [];

	if (child.noSession) list.push("no-session");

	if (health.kind === "stale") list.push("stale");

	if (health.kind === "current") list.push(...stuckSigns(health.state, now));

	return list;
}

function currentTool(state: ChildStateSnapshot) {
	return state.runningTools.reduce<ChildRunningTool | undefined>(
		(latest, tool) => (!latest || tool.startedAt >= latest.startedAt ? tool : latest),
		undefined,
	);
}

interface ChildFacts {
	child: ObservedChild;
	now: number;
	health: StateHealth;
	state: ChildStateSnapshot | undefined;
	tool: ChildRunningTool | undefined;
	jobsLive: boolean;
	jobsText: string | undefined;
	flags: string[];
}

function factsOf(child: ObservedChild, read: ChildStateRead, clock: ObservationClock) {
	const health = stateHealth(child, read, clock);
	const state = health.kind === "unknown" ? undefined : health.state;
	const jobsLive = health.kind === "current" && health.state.state !== "exited" && child.place?.exited !== true;

	return {
		child,
		now: clock.now,
		health,
		state,
		tool: state && currentTool(state),
		jobsLive,
		jobsText: state && jobsLive ? runningJobsText(state) : undefined,
		flags: flags(child, health, clock.now),
	} satisfies ChildFacts;
}

function toolActivity(tool: ChildRunningTool, { health, now }: ChildFacts) {
	return health.kind === "stale"
		? `last known: ${tool.name}, started ${age(tool.startedAt, now)} ago`
		: `${tool.name} running ${age(tool.startedAt, now)}`;
}

function stateFor(state: ChildStateSnapshot, now: number) {
	return `${STATE_LABELS[state.state]} ${age(state.since, now)}`;
}

function contextPercent(state: ChildStateSnapshot) {
	return state.context?.percent == null ? [] : [`ctx ${Math.round(state.context.percent)}%`];
}

export function formatRosterLine(child: ObservedChild, read: ChildStateRead, clock: ObservationClock) {
	const facts = factsOf(child, read, clock);
	const { state, tool, jobsText } = facts;
	const parts = [identity(child)];

	if (state) {
		parts.push(stateFor(state, clock.now));

		if (tool) parts.push(toolActivity(tool, facts));

		if (jobsText) parts.push(jobsText);
		parts.push(...contextPercent(state));
	} else parts.push("state unknown");

	const shown = [...(child.mode ? [child.mode] : []), ...facts.flags];

	if (shown.length > 0) parts.push(shown.join(", "));

	return parts.join(" · ");
}

function argumentLines(args: string) {
	const cutByChild = args.endsWith("…");

	try {
		const value = parseJson(args);

		if (isJsonObject(value)) {
			return Object.entries(value).flatMap(([key, field]) => {
				const text = readJsonString(field) ?? JSON.stringify(field ?? null);

				return text.includes("\n")
					? [`${key}:`].concat(text.split("\n").map((line) => `  ${line}`))
					: [`${key}: ${text}`];
			});
		}
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
	}

	return cutByChild ? [args, "(arguments cut at 2 KB: open the entry for all of them)"] : [args];
}

function rootOf(state: ChildStateSnapshot, tool: ChildRunningTool) {
	let root = tool;
	const seen = new Set<string>();

	while (root.parentId !== undefined && !seen.has(root.id)) {
		seen.add(root.id);
		root = state.runningTools.find((candidate) => candidate.id === root.parentId) ?? { ...root, parentId: undefined };
	}

	return root;
}

function entryNumberOf(history: HistoryRead | undefined, state: ChildStateSnapshot, tool: ChildRunningTool) {
	if (history?.kind !== "ok") return undefined;
	const root = rootOf(state, tool);
	const entry = history.index.entries.findLast((candidate) => candidate.callId === root.id);

	if (!entry) return undefined;

	return root.id === tool.id ? entry.number : nestedNumber(entry.number, root.id, tool.id);
}

function outputLines(tool: ChildRunningTool, now: number) {
	if (tool.output === undefined) return ["  no output yet"];
	const when = tool.outputAt === undefined ? "" : `, last output ${age(tool.outputAt, now)} ago`;

	return [
		`  output so far (last 2 KB${when}):`,
		...tool.output.split("\n").map((line) => `  | ${escapeControl(line)}`),
	];
}

function runningLines(
	state: ChildStateSnapshot,
	tool: ChildRunningTool,
	history: HistoryRead | undefined,
	now: number,
) {
	const parent = tool.parentId ? state.runningTools.find((candidate) => candidate.id === tool.parentId) : undefined;
	const number = entryNumberOf(history, state, tool);
	const parentNumber = parent ? entryNumberOf(history, state, parent) : undefined;

	const inside = parent
		? ` (inside ${parentNumber ?? parent.id} ${parent.name}, running ${age(parent.startedAt, now)})`
		: "";

	const others = state.runningTools.length - (parent ? 2 : 1);
	const more = others > 0 ? ` · ${others} more running` : "";

	return [
		`running: ${number === undefined ? "" : `${number} `}${tool.name} · call running ${age(tool.startedAt, now)}${inside}${more}`,
		...argumentLines(tool.args).map((line) => `  ${line}`),
		...outputLines(tool, now),
	];
}

function stoppedCall(interrupt: ChildInterrupt) {
	return interrupt.stopped.map((call) => `${call.name} ${cut(call.args, INTERRUPT_ARGS_CHARS)}`).join(" and ");
}

function interruptStatusLine(interrupt: ChildInterrupt | undefined, now: number) {
	if (!interrupt) return undefined;

	if (interrupt.stopped.length === 0) return "interrupt: delivered without stopping (child was idle or holding)";
	const ranMs = Math.max(...interrupt.stopped.map((call) => call.ranMs));

	if (interrupt.resumedAt !== undefined) {
		return `interrupt: stopped ${stoppedCall(interrupt)} after ${formatElapsed(ranMs / 1000)}, message delivered`;
	}

	return `interrupt: not stopped yet (${stoppedCall(interrupt)} still running ${formatCountingElapsed((ranMs + Math.max(0, now - interrupt.at)) / 1000)})`;
}

function contextLine(state: ChildStateSnapshot) {
	const parts: string[] = [];
	const context = state.context;

	if (context) {
		const tokens = context.tokens === null ? "unknown tokens" : `${context.tokens} tokens`;
		const percent = context.percent === null ? "" : ` (${Math.round(context.percent)}%)`;
		parts.push(`context: ${tokens}${percent}`);
	}

	if (state.thinkingLevel) parts.push(`thinking ${state.thinkingLevel}`);

	return parts.length > 0 ? parts.join(" · ") : undefined;
}

function exitedLine(health: StateHealth, read: ChildStateRead, now: number) {
	if (health.kind === "unknown") {
		const why = read.kind === "missing" ? "it wrote no state file" : health.reason;

		return `state: exited (its member record says so); no last known facts: ${why}`;
	}

	if (health.kind !== "stale") return undefined;
	const { state } = health;

	return `state: exited (${health.reason}); last known: ${STATE_LABELS[state.state]} since ${age(state.since, now)} ago`;
}

const SETTING_KINDS: ReadonlySet<HistoryEntryKind> = new Set(["model", "thinking-level"]);

function firstOwnStep(history: HistoryRead | undefined) {
	if (history?.kind !== "ok") return undefined;
	const entries = history.index.entries;
	const first = entries.findIndex((entry) => !SETTING_KINDS.has(entry.kind));

	return first > 0 ? entries[first].number : undefined;
}

function stepsText(history: HistoryRead | undefined, state: ChildStateSnapshot) {
	if (history?.kind !== "ok") return "";
	const active = activeBranchLines(history.index, state.branchMove);
	const abandoned = history.index.entries.filter((entry) => !active.has(entry.line)).length;
	const own = firstOwnStep(history);
	const settings = own === undefined ? [] : [`from step ${own}; the steps before it are model and thinking settings`];
	const notes = [...settings, ...(abandoned > 0 ? [`${abandoned} abandoned`] : [])];

	return ` · steps ${history.index.entries.length}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

function activityLine(child: ObservedChild, state: ChildStateSnapshot, history: HistoryRead | undefined, now: number) {
	const finished = state.recentToolCalls.reduce((latest, call) => Math.max(latest, call.endedAt), 0);
	const lastStep = finished > 0 ? ` · last finished step ${age(finished, now)} ago` : "";

	return `total runtime ${age(child.startTime, now)} · last activity ${age(state.lastActivityAt, now)} ago${lastStep} · turns ${state.turns}${stepsText(history, state)} · tool calls ${state.toolCalls} (${state.nestedToolCalls} nested)`;
}

function stateLines(facts: ChildFacts, read: ChildStateRead, history: HistoryRead | undefined) {
	const { child, health, tool, jobsLive, now } = facts;
	const exited = child.place?.exited ? exitedLine(health, read, now) : undefined;

	if (health.kind === "unknown") return [exited ?? `state: unknown (${health.reason})`];
	const { state } = health;
	const liveJobs = jobsLive && state.state === "idle" ? runningJobs(state).length : 0;
	const jobsText = liveJobs > 0 ? ` · ${counted(liveJobs, "background job")} still running` : "";
	const stateText = `${STATE_LABELS[state.state]} since ${age(state.since, now)} ago${jobsText}`;

	const lines = [
		exited ??
			(health.kind === "stale" ? `state: stale (${health.reason}); last known: ${stateText}` : `state: ${stateText}`),
		...(tool ? runningLines(state, tool, history, now) : []),
	];

	const interrupt = interruptStatusLine(state.interrupt, now);

	if (interrupt) lines.push(interrupt);
	lines.push(...jobSummaryLines(state, now, jobsLive));
	lines.push(activityLine(child, state, history, now));
	const context = contextLine(state);

	if (context) lines.push(context);

	if (state.lastError) {
		const error = state.lastError;
		lines.push(`last failure: ${error.source}: "${cut(error.message, ERROR_CHARS)}" (${age(error.at, now)} ago)`);
	}

	const reply = state.outputLines.at(-1);

	if (reply !== undefined) lines.push(`last reply: "${cut(reply, REPLY_CHARS)}"`);

	return lines;
}

function messageHint(purpose: string, who: string, kind: "background" | "interrupt") {
	return ` To ${purpose}: ${SUBAGENT_MESSAGE_TOOL_NAME}({ to: ${JSON.stringify(who)}, kind: "${kind}", message: "…" }).`;
}

function nextCalls({ child: { id: who }, state, tool }: ChildFacts, history: HistoryRead | undefined) {
	const number = tool && state ? entryNumberOf(history, state, tool) : undefined;
	const calls: string[] = [];

	if (number !== undefined && history?.kind === "ok" && history.index.byNumber.has(number)) {
		calls.push(`${subagentStatusCall({ who, open: number })} shows the running call in full`);
	}

	const own = firstOwnStep(history);

	if (own) calls.push(`${subagentStatusCall({ who, open: own })} shows its first step`);

	if (history?.kind === "ok") {
		calls.push(
			`${subagentStatusCall({ who, steps: "-20" })} lists its last 20 steps`,
			`${subagentStatusCall({ who, search: "<pattern>" })} searches the steps of its session`,
		);
	}

	const job = state?.jobs?.find((candidate) => candidate.state === "running") ?? state?.jobs?.[0];

	if (job) {
		calls.push(
			`${subagentStatusCall({ who, open: job.id })} shows a job's command and its log, head and tail`,
			`${subagentStatusCall({ who, open: job.id, search: "<pattern>" })} searches that log`,
		);
	}

	const looks = calls.length > 0 ? ` ${calls.join(" · ")}.` : "";
	const interrupt = tool ? messageHint("stop the running call and give new direction", who, "interrupt") : "";

	const background =
		tool?.name === "bash"
			? messageHint("let the command run on as a job of the child while the child goes on", who, "background")
			: "";

	return looks !== "" || interrupt !== "" ? [`Next:${looks}${interrupt}${background}`] : [];
}

function buildNote(history: HistoryRead | undefined) {
	if (
		history?.kind !== "ok" ||
		!history.build.cold ||
		history.build.ms < SLOW_BUILD_MS ||
		history.build.bytes < SLOW_BUILD_BYTES
	) {
		return [];
	}

	const megabytes = (history.build.bytes / 1024 / 1024).toFixed(1);

	return [
		`note: read its whole session file (${megabytes} MB) in ${Math.round(history.build.ms)} ms to number its steps; later calls read only new lines`,
	];
}

export function formatSummary(
	child: ObservedChild,
	read: ChildStateRead,
	clock: ObservationClock,
	history?: HistoryRead,
) {
	const facts = factsOf(child, read, clock);
	const generation = facts.state ? ` · generation ${facts.state.generation}` : "";
	const mode = child.mode ? ` · ${child.mode}` : "";
	const alertsGoTo = child.place?.alertsGoTo;

	const alerts =
		alertsGoTo === undefined
			? []
			: [
					`alerts: none for you: needs-attention alerts about ${cut(child.name, NAME_CHARS)} go only to its parent, ${cut(alertsGoTo, NAME_CHARS)}.`,
				];

	return [
		`${identity(child)}${mode}${generation}`,
		...alerts,
		...stateLines(facts, read, history),
		...(facts.flags.length > 0 ? [`flags: ${facts.flags.join(", ")}`] : []),
		...buildNote(history),
		...nextCalls(facts, history),
	].join("\n");
}

const RUNNING_STATES = new Set<ChildRunState>([
	"starting",
	"waiting-model",
	"streaming",
	"tools",
	"compacting",
	"reloading",
]);

function displayState({ health, jobsText }: ChildFacts) {
	if (health.kind !== "current") return "none";
	const { state } = health;

	if (RUNNING_STATES.has(state.state) || jobsText !== undefined) return "running";

	return state.state === "idle" ? "ok" : "none";
}

function counted(count: number, noun: string) {
	return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

function compactTokens(tokens: number) {
	if (tokens >= 1_000_000) return `${Number((tokens / 1_000_000).toFixed(1))}M`;

	return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(tokens);
}

function contextShort(state: ChildStateSnapshot) {
	const context = state.context;

	if (!context) return undefined;
	const window = context.window ? `/${compactTokens(context.window)}` : "";
	const tokens = context.tokens === null ? "?" : compactTokens(context.tokens);
	const percent = context.percent === null ? "" : ` (${Math.round(context.percent)}%)`;

	return `ctx ${tokens}${window}${percent}`;
}

export function rosterDisplayRow(child: ObservedChild, read: ChildStateRead, clock: ObservationClock) {
	const facts = factsOf(child, read, clock);
	const { health, state, tool, jobsText } = facts;
	const parts: string[] = [];

	if (!state) parts.push("state unknown");
	else if (tool) parts.push(toolActivity(tool, facts));
	else parts.push(`${health.kind === "stale" ? "last known: " : ""}${stateFor(state, clock.now)}`);

	if (jobsText) parts.push(jobsText);
	parts.push(`${age(child.startTime, clock.now)} total`, ...(state ? contextPercent(state) : []), ...facts.flags);

	return {
		name: cut(child.name, NAME_CHARS),
		agent: child.agent ? cut(child.agent, NAME_CHARS) : undefined,
		path: child.place?.path || undefined,
		state: displayState(facts),
		text: parts.join(" · "),
	} satisfies DisplayRosterRow;
}

function summaryHeadline(facts: ChildFacts, history: HistoryRead | undefined) {
	const { child, health, tool, jobsText, now } = facts;

	if (health.kind === "unknown") return child.place?.exited ? "exited" : `state unknown (${health.reason})`;
	const { state } = health;

	if (tool && health.kind === "current") {
		const output = tool.outputAt === undefined ? " · no output yet" : ` · last output ${age(tool.outputAt, now)} ago`;
		const number = entryNumberOf(history, state, tool);

		return `${number === undefined ? "" : `#${number} `}${toolActivity(tool, facts)}${output}`;
	}

	const text = stateFor(state, now);

	if (jobsText && state.state === "idle") return `${text} · ${jobsText}`;

	if (health.kind !== "stale") return text;

	return `${child.place?.exited ? "exited" : "stale"}: ${health.reason}; last known ${text}`;
}

export function summaryDisplay(
	child: ObservedChild,
	read: ChildStateRead,
	clock: ObservationClock,
	history?: HistoryRead,
) {
	const observed = factsOf(child, read, clock);
	const { state, jobsLive } = observed;
	const tool = observed.health.kind === "current" ? observed.tool : undefined;
	const facts = [`${age(child.startTime, clock.now)} total`];

	if (state) {
		facts.push(counted(state.turns, "turn"), counted(state.toolCalls, "tool call"));
		const context = contextShort(state);

		if (context) facts.push(context);
	}

	facts.push(...observed.flags);
	const reply = state?.outputLines.at(-1);
	const error = state?.lastError;

	return {
		kind: "summary",
		name: child.name,
		state: displayState(observed),
		headline: summaryHeadline(observed, history),
		call: tool ? displayCallFromText(tool.name, tool.args) : undefined,
		output:
			tool?.output === undefined ? undefined : { lines: tool.output.split("\n").map((line) => escapeControl(line)) },
		facts: facts.join(" · "),
		reply: reply === undefined ? undefined : cut(reply, REPLY_CHARS),
		failure: error
			? `${error.source}: ${cut(error.message, ERROR_CHARS)} (${age(error.at, clock.now)} ago)`
			: undefined,
		jobs: state ? jobDisplayRows(state, clock.now, jobsLive) : undefined,
	} satisfies StatusDisplay;
}

export function statusFingerprint(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	const health = stateHealth(child, read, probe);
	const exited = child.place?.exited === true;

	if (health.kind === "unknown") return `unknown|${exited}|${health.reason}`;
	const state = health.state;
	const running = state.runningTools.map((tool) => `${tool.id}#${tool.outputRevision ?? 0}`).join(",");

	const interrupt = state.interrupt
		? `${state.interrupt.letterId}:${state.interrupt.stopped.length}:${state.interrupt.resumedAt ?? 0}`
		: "";

	const jobs = (state.jobs ?? []).map((job) => `${job.id}:${job.state}#${job.outputRevision ?? 0}`).join(",");

	return [
		health.kind,
		exited,
		state.generation,
		state.state,
		running,
		state.turns,
		state.toolCalls,
		state.nestedToolCalls,
		state.lastError?.at ?? 0,
		interrupt,
		jobs,
	].join("|");
}
