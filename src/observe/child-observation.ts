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
import { displayCallFromText } from "./subagent-status-display-build.ts";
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

function cap(text: string, chars: number) {
	return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

function identity(child: ObservedChild) {
	const agent = child.agent ? ` ${agentTag(cap(child.agent, NAME_CHARS))}` : "";
	const path = child.place?.path ? ` · ${child.place.path}` : "";

	return `${cap(child.name, NAME_CHARS)} [${child.id}]${agent}${path}`;
}

function jobsLive(child: ObservedChild, health: StateHealth) {
	return health.kind === "current" && health.state.state !== "exited" && child.place?.exited !== true;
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

export function formatRosterLine(child: ObservedChild, read: ChildStateRead, clock: ObservationClock) {
	const health = stateHealth(child, read, clock);
	const parts = [identity(child)];

	if (health.kind === "unknown") {
		parts.push("state unknown");
	} else {
		const { state } = health;
		parts.push(`${STATE_LABELS[state.state]} ${age(state.since, clock.now)}`);
		const tool = currentTool(state);

		if (tool && health.kind === "stale")
			parts.push(`last known: ${tool.name}, started ${age(tool.startedAt, clock.now)} ago`);
		else if (tool) parts.push(`${tool.name} running ${age(tool.startedAt, clock.now)}`);
		const jobs = jobsLive(child, health) ? runningJobsText(state) : undefined;

		if (jobs) parts.push(jobs);

		if (state.context?.percent != null) parts.push(`ctx ${Math.round(state.context.percent)}%`);
	}

	const shown = [...(child.mode ? [child.mode] : []), ...flags(child, health, clock.now)];

	if (shown.length > 0) parts.push(shown.join(", "));

	return parts.join(" · ");
}

function argumentLines(args: string) {
	const cut = args.endsWith("…");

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

	return cut ? [args, "(arguments cut at 2 KB: open the entry for all of them)"] : [args];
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

function runningLines(state: ChildStateSnapshot, history: HistoryRead | undefined, now: number) {
	const tool = currentTool(state);

	if (!tool) return [];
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
	return interrupt.stopped
		.map((call) => {
			const args =
				call.args.length > INTERRUPT_ARGS_CHARS ? `${call.args.slice(0, INTERRUPT_ARGS_CHARS - 1)}…` : call.args;

			return `${call.name} ${args}`;
		})
		.join(" and ");
}

export function interruptStatusLine(interrupt: ChildInterrupt | undefined, now: number) {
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

function stateLines(
	child: ObservedChild,
	health: StateHealth,
	read: ChildStateRead,
	history: HistoryRead | undefined,
	now: number,
) {
	const exited = child.place?.exited ? exitedLine(health, read, now) : undefined;

	if (health.kind === "unknown") return [exited ?? `state: unknown (${health.reason})`];
	const { state } = health;
	const liveJobs = jobsLive(child, health) && state.state === "idle" ? runningJobs(state).length : 0;
	const jobsText = liveJobs > 0 ? ` · ${liveJobs} background job${liveJobs === 1 ? "" : "s"} still running` : "";
	const stateText = `${STATE_LABELS[state.state]} since ${age(state.since, now)} ago${jobsText}`;

	const lines = [
		exited ??
			(health.kind === "stale" ? `state: stale (${health.reason}); last known: ${stateText}` : `state: ${stateText}`),
		...runningLines(state, history, now),
	];

	const interrupt = interruptStatusLine(state.interrupt, now);

	if (interrupt) lines.push(interrupt);
	lines.push(...jobSummaryLines(state, now, jobsLive(child, health)));
	lines.push(activityLine(child, state, history, now));
	const context = contextLine(state);

	if (context) lines.push(context);

	if (state.lastError) {
		const error = state.lastError;
		lines.push(`last failure: ${error.source}: "${cap(error.message, ERROR_CHARS)}" (${age(error.at, now)} ago)`);
	}

	const reply = state.outputLines.at(-1);

	if (reply !== undefined) lines.push(`last reply: "${cap(reply, REPLY_CHARS)}"`);

	return lines;
}

function nextCalls(child: ObservedChild, state: ChildStateSnapshot | undefined, history: HistoryRead | undefined) {
	const who = JSON.stringify(child.id);
	const tool = state ? currentTool(state) : undefined;
	const number = tool && state ? entryNumberOf(history, state, tool) : undefined;
	const calls: string[] = [];

	if (number !== undefined && history?.kind === "ok" && history.index.byNumber.has(number)) {
		calls.push(`subagent_status({ who: ${who}, open: "${number}" }) shows the running call in full`);
	}

	const own = firstOwnStep(history);

	if (own) calls.push(`subagent_status({ who: ${who}, open: "${own}" }) shows its first step`);

	if (history?.kind === "ok") {
		calls.push(
			`subagent_status({ who: ${who}, steps: "-20" }) lists its last 20 steps`,
			`subagent_status({ who: ${who}, search: "<pattern>" }) searches the steps of its session`,
		);
	}

	const job = state?.jobs?.find((candidate) => candidate.state === "running") ?? state?.jobs?.[0];

	if (job) {
		calls.push(
			`subagent_status({ who: ${who}, open: "${job.id}" }) shows a job's command and its log, head and tail`,
			`subagent_status({ who: ${who}, open: "${job.id}", search: "<pattern>" }) searches that log`,
		);
	}

	const background =
		tool?.name === "bash"
			? ` To let the command run on as a job of the child while the child goes on: subagent_message({ to: ${who}, kind: "background", message: "…" }).`
			: "";

	const interrupt = tool
		? ` To stop the running call and give new direction: subagent_message({ to: ${who}, kind: "interrupt", message: "…" }).${background}`
		: "";

	return calls.length > 0 || interrupt !== ""
		? [`Next: ${calls.join(" · ")}.${interrupt}`.replace("Next: .", "Next:")]
		: [];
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
	const health = stateHealth(child, read, clock);
	const generation = health.kind === "unknown" ? "" : ` · generation ${health.state.generation}`;
	const mode = child.mode ? ` · ${child.mode}` : "";
	const alertsGoTo = child.place?.alertsGoTo;

	const alerts =
		alertsGoTo === undefined
			? []
			: [
					`alerts: none for you: needs-attention alerts about ${cap(child.name, NAME_CHARS)} go only to its parent, ${cap(alertsGoTo, NAME_CHARS)}.`,
				];

	const extraFlags = flags(child, health, clock.now);

	return [
		`${identity(child)}${mode}${generation}`,
		...alerts,
		...stateLines(child, health, read, history, clock.now),
		...(extraFlags.length > 0 ? [`flags: ${extraFlags.join(", ")}`] : []),
		...buildNote(history),
		...nextCalls(child, health.kind === "unknown" ? undefined : health.state, history),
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

function displayState(child: ObservedChild, health: StateHealth) {
	if (health.kind !== "current") return "none";
	const { state } = health;

	if (RUNNING_STATES.has(state.state) || (jobsLive(child, health) && runningJobs(state).length > 0)) return "running";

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
	const health = stateHealth(child, read, clock);
	const parts: string[] = [];

	if (health.kind === "unknown") parts.push("state unknown");
	else {
		const tool = currentTool(health.state);
		const known = health.kind === "stale" ? "last known: " : "";

		if (tool && health.kind === "stale")
			parts.push(`${known}${tool.name}, started ${age(tool.startedAt, clock.now)} ago`);
		else if (tool) parts.push(`${tool.name} running ${age(tool.startedAt, clock.now)}`);
		else parts.push(`${known}${STATE_LABELS[health.state.state]} ${age(health.state.since, clock.now)}`);
		const jobs = jobsLive(child, health) ? runningJobsText(health.state) : undefined;

		if (jobs) parts.push(jobs);
	}

	parts.push(`${age(child.startTime, clock.now)} total`);

	if (health.kind !== "unknown" && health.state.context?.percent != null) {
		parts.push(`ctx ${Math.round(health.state.context.percent)}%`);
	}

	parts.push(...flags(child, health, clock.now));

	return {
		name: cap(child.name, NAME_CHARS),
		agent: child.agent ? cap(child.agent, NAME_CHARS) : undefined,
		path: child.place?.path || undefined,
		state: displayState(child, health),
		text: parts.join(" · "),
	} satisfies DisplayRosterRow;
}

function summaryHeadline(child: ObservedChild, health: StateHealth, now: number, history: HistoryRead | undefined) {
	if (health.kind === "unknown") return child.place?.exited ? "exited" : `state unknown (${health.reason})`;
	const { state } = health;
	const tool = currentTool(state);

	if (tool && health.kind === "current") {
		const output = tool.outputAt === undefined ? " · no output yet" : ` · last output ${age(tool.outputAt, now)} ago`;
		const number = entryNumberOf(history, state, tool);

		return `${number === undefined ? "" : `#${number} `}${tool.name} running ${age(tool.startedAt, now)}${output}`;
	}

	const text = `${STATE_LABELS[state.state]} ${age(state.since, now)}`;
	const jobs = jobsLive(child, health) && state.state === "idle" ? runningJobsText(state) : undefined;

	if (jobs) return `${text} · ${jobs}`;

	if (health.kind !== "stale") return text;

	return `${child.place?.exited ? "exited" : "stale"}: ${health.reason}; last known ${text}`;
}

export function summaryDisplay(
	child: ObservedChild,
	read: ChildStateRead,
	clock: ObservationClock,
	history?: HistoryRead,
) {
	const health = stateHealth(child, read, clock);
	const headline = summaryHeadline(child, health, clock.now, history);
	const state = health.kind === "unknown" ? undefined : health.state;
	const tool = state ? currentTool(state) : undefined;
	const facts = [`${age(child.startTime, clock.now)} total`];

	if (state) {
		facts.push(counted(state.turns, "turn"), counted(state.toolCalls, "tool call"));
		const context = contextShort(state);

		if (context) facts.push(context);
	}

	facts.push(...flags(child, health, clock.now));
	const reply = state?.outputLines.at(-1);
	const error = state?.lastError;

	return {
		kind: "summary",
		name: child.name,
		state: displayState(child, health),
		headline,
		call: tool && health.kind === "current" ? displayCallFromText(tool.name, tool.args) : undefined,
		output:
			tool?.output === undefined || health.kind !== "current"
				? undefined
				: { lines: tool.output.split("\n").map((line) => escapeControl(line)) },
		facts: facts.join(" · "),
		reply: reply === undefined ? undefined : cap(reply, REPLY_CHARS),
		failure: error
			? `${error.source}: ${cap(error.message, ERROR_CHARS)} (${age(error.at, clock.now)} ago)`
			: undefined,
		jobs: state ? jobDisplayRows(state, clock.now, jobsLive(child, health)) : undefined,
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
