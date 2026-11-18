import { statSync } from "node:fs";
import type {
	ChildRunState,
	ChildRunningTool,
	ChildStateRead,
	ChildStateSnapshot,
} from "../session/child-state-sidecar.ts";
import { readSessionSteps } from "../session/session-steps.ts";
import type { RunningSubagent } from "../types.ts";
import { stuckSigns } from "./child-attention.ts";
import { formatElapsed } from "./elapsed-format.ts";

export interface ObservedPlace {
	path: string | undefined;
	alertsGoTo: string | undefined;
	exited: boolean;
}

export interface ObservedChild extends Pick<
	RunningSubagent,
	"id" | "name" | "agent" | "noSession" | "startTime" | "sessionFile"
> {
	mode: RunningSubagent["mode"] | undefined;
	place?: ObservedPlace;
}

export interface ProcessProbe {
	isProcessAlive(pid: number): boolean;
}

export interface ObservationClock extends ProcessProbe {
	now: number;
}

export const DEFAULT_STEPS_LIMIT = 20;

const DEFAULT_STEPS_BYTES = 4096;

export const MAX_STEPS_LIMIT = 80;

const MAX_STEPS_BYTES = 16_384;

const STATUS_DIGEST_BYTES = 1024;

const NAME_CHARS = 40;

const RUNNING_ARGS_CHARS = 60;

const CALL_ARGS_CHARS = 40;

const ERROR_CHARS = 80;

const OUTPUT_LINE_CHARS = 100;

const EARLIER_RUN_SLACK_MS = 1000;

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

type StateHealth =
	| { kind: "unknown"; reason: string }
	| { kind: "stale"; reason: string; state: ChildStateSnapshot }
	| { kind: "current"; state: ChildStateSnapshot };

function cap(text: string, chars: number) {
	return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

function age(from: number, now: number) {
	return formatElapsed(Math.max(0, now - from) / 1000);
}

function stateHealth(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	if (read.kind === "missing") {
		return {
			kind: "unknown",
			reason: "no state file yet: the child is starting, or observation is off in it",
		} satisfies StateHealth;
	}

	if (read.kind === "unreadable")
		return { kind: "unknown", reason: `state file unreadable: ${read.reason}` } satisfies StateHealth;
	const state = read.state;

	if (state.updatedAt < child.startTime - EARLIER_RUN_SLACK_MS) {
		return { kind: "stale", reason: "written by an earlier run of this session", state } satisfies StateHealth;
	}

	if (state.state !== "exited" && !probe.isProcessAlive(state.pid)) {
		return {
			kind: "stale",
			reason: `process ${state.pid} ended without recording its exit`,
			state,
		} satisfies StateHealth;
	}

	return { kind: "current", state } satisfies StateHealth;
}

function identity(child: ObservedChild) {
	const agent = child.agent ? ` (${cap(child.agent, NAME_CHARS)})` : "";
	const path = child.place?.path ? ` · ${child.place.path}` : "";

	return `${cap(child.name, NAME_CHARS)} [${child.id}]${agent}${path}`;
}

export function currentChildState(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	const health = stateHealth(child, read, probe);

	return health.kind === "current" ? health.state : undefined;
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

		if (tool) parts.push(`${tool.name} ${age(tool.startedAt, clock.now)}`);

		if (state.context?.percent != null) parts.push(`ctx ${Math.round(state.context.percent)}%`);
	}

	const shown = [...(child.mode ? [child.mode] : []), ...flags(child, health, clock.now)];

	if (shown.length > 0) parts.push(shown.join(", "));

	return parts.join(" · ");
}

function runningLine(state: ChildStateSnapshot, now: number) {
	const tool = currentTool(state);

	if (!tool) return undefined;
	const parent = tool.parentId ? state.runningTools.find((candidate) => candidate.id === tool.parentId) : undefined;
	const inside = parent ? ` (inside ${parent.name} ${parent.id}, running ${age(parent.startedAt, now)})` : "";
	const others = state.runningTools.length - (parent ? 2 : 1);
	const more = others > 0 ? ` · ${others} more running` : "";

	return `running: ${tool.name} ${cap(tool.args, RUNNING_ARGS_CHARS)} · ${age(tool.startedAt, now)}${inside}${more}`;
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

function recentCallsLine(state: ChildStateSnapshot) {
	if (state.recentToolCalls.length === 0) return undefined;

	const calls = state.recentToolCalls.map((call) => {
		const duration = call.durationMs === undefined ? "" : ` ${(call.durationMs / 1000).toFixed(1)}s`;

		return `${call.name} ${cap(call.args, CALL_ARGS_CHARS)} ${call.isError ? "error" : "ok"}${duration}`;
	});

	return `last calls: ${calls.join("; ")}`;
}

function exitedLine(health: StateHealth, read: ChildStateRead, now: number) {
	if (health.kind === "unknown") {
		const why = read.kind === "missing" ? "it wrote no state file" : health.reason;

		return `state: exited (its member record says so); no last known facts: ${why}`;
	}

	if (health.kind !== "stale") return undefined;
	const { state } = health;

	return `state: exited (${health.reason}); last known: ${STATE_LABELS[state.state]} for ${age(state.since, now)}`;
}

function stateLines(child: ObservedChild, health: StateHealth, read: ChildStateRead, now: number) {
	const exited = child.place?.exited ? exitedLine(health, read, now) : undefined;

	if (health.kind === "unknown") return [exited ?? `state: unknown (${health.reason})`];
	const { state } = health;
	const stateText = `${STATE_LABELS[state.state]} for ${age(state.since, now)}`;

	const lines = [
		exited ??
			(health.kind === "stale" ? `state: stale (${health.reason}); last known: ${stateText}` : `state: ${stateText}`),
	];

	const running = runningLine(state, now);

	if (running) lines.push(running);
	lines.push(
		`last activity: ${age(state.lastActivityAt, now)} ago · turns ${state.turns} · tool calls ${state.toolCalls} (${state.nestedToolCalls} nested)`,
	);
	const context = contextLine(state);

	if (context) lines.push(context);
	const calls = recentCallsLine(state);

	if (calls) lines.push(calls);

	if (state.lastError) {
		const error = state.lastError;
		lines.push(`last failure: ${error.source}: "${cap(error.message, ERROR_CHARS)}" (${age(error.at, now)} ago)`);
	}

	return lines;
}

export function formatStatusDigest(child: ObservedChild, read: ChildStateRead, clock: ObservationClock) {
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

	const head = [`${identity(child)}${mode}${generation}`, ...alerts, ...stateLines(child, health, read, clock.now)];

	const extraFlags = flags(child, health, clock.now);
	const tail = extraFlags.length > 0 ? [`flags: ${extraFlags.join(", ")}`] : [];

	const output =
		health.kind === "unknown" ? [] : health.state.outputLines.map((line) => `  | ${cap(line, OUTPUT_LINE_CHARS)}`);

	for (let keep = output.length; ; keep--) {
		const shown = keep > 0 ? ["output:", ...output.slice(output.length - keep)] : [];
		const digest = [...head, ...shown, ...tail].join("\n");

		if (keep <= 1 || Buffer.byteLength(digest) <= STATUS_DIGEST_BYTES) return digest;
	}
}

function stepsBytes(limit: number) {
	return Math.max(DEFAULT_STEPS_BYTES, Math.floor((limit * MAX_STEPS_BYTES) / MAX_STEPS_LIMIT));
}

export function formatStepsView(child: ObservedChild, read: ChildStateRead, limit: number, clock: ObservationClock) {
	const state = read.kind === "ok" ? read.state : undefined;

	if (child.noSession || state?.transcript === false) {
		const status = formatStatusDigest(child, read, clock);

		return `steps: not available: this child runs with no-session and writes no transcript. Status:\n${status}`;
	}

	const steps = readSessionSteps(child.sessionFile, {
		branchMove: state?.branchMove,
		runningToolIds: new Set((state?.runningTools ?? []).map((tool) => tool.id)),
	});

	if (steps.kind === "missing") {
		return `${identity(child)} steps: no transcript yet: Pi writes the session file after the child's first reply.`;
	}

	const header = `${identity(child)} steps along the active branch, oldest first:`;
	const notes = steps.notes.map((note) => `note: ${note}`);
	const markerReserve = Buffer.byteLength(`… ${steps.records.length} older records dropped\n`);
	let budget = stepsBytes(limit) - Buffer.byteLength([header, ...notes].join("\n")) - markerReserve;
	const kept: string[] = [];

	for (let index = steps.records.length - 1; index >= 0 && kept.length < limit; index--) {
		const bytes = Buffer.byteLength(steps.records[index]) + 1;

		if (bytes > budget) break;
		budget -= bytes;
		kept.unshift(steps.records[index]);
	}

	const dropped = steps.records.length - kept.length;
	const marker = dropped > 0 ? [`… ${dropped} older records dropped`] : [];

	return [header, ...marker, ...kept, ...notes].join("\n");
}

export function statusFingerprint(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	const health = stateHealth(child, read, probe);
	const source = read.kind === "ok" ? read.raw : read.kind === "unreadable" ? read.reason : "";

	return `${health.kind}|${child.place?.exited === true}|${source}`;
}

export function stepsFingerprint(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe) {
	let transcript = "none";

	try {
		const stats = statSync(child.sessionFile);
		transcript = `${stats.size}:${stats.mtimeMs}`;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}

	return `${statusFingerprint(child, read, probe)}|${transcript}`;
}
