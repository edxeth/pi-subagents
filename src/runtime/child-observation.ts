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

/** Where an observed member sits in the observer's tree (ticket 13); only a view through the tree directory has it. */
export interface ObservedPlace {
	/** Its tree path, such as `root/lead/fixer`; undefined when the view lacks a link up to the top-level session. */
	path: string | undefined;
	/** Its parent's name when that parent is not the observer: only the direct parent receives its alerts. */
	alertsGoTo: string | undefined;
	/** Its member record says its run ended, or names a process that is gone. */
	exited: boolean;
}

/**
 * The facts of an observed member the views use. A running direct child's
 * record has all of them but `place`; a member below it is known from its
 * member record, which does not hold the mode.
 */
export interface ObservedChild extends Pick<
	RunningSubagent,
	"id" | "name" | "agent" | "noSession" | "startTime" | "sessionFile"
> {
	mode: RunningSubagent["mode"] | undefined;
	place?: ObservedPlace;
}

/** Liveness of the process that wrote a state file. */
export interface ProcessProbe {
	isProcessAlive(pid: number): boolean;
}

/** The time the views measure ages against, and the liveness probe. */
export interface ObservationClock extends ProcessProbe {
	now: number;
}

/** Default size of the steps view: records and bytes. */
export const DEFAULT_STEPS_LIMIT = 20;

const DEFAULT_STEPS_BYTES = 4096;

/** Largest steps view: records and bytes. */
export const MAX_STEPS_LIMIT = 80;

const MAX_STEPS_BYTES = 16_384;

/** About 1 KB: the status digest drops older output lines to stay within it. */
const STATUS_DIGEST_BYTES = 1024;

/** Display caps, in characters, that keep the digest near its size. */
const NAME_CHARS = 40;

const RUNNING_ARGS_CHARS = 60;

const CALL_ARGS_CHARS = 40;

const ERROR_CHARS = 80;

const OUTPUT_LINE_CHARS = 100;

/** A state file written this long before the run started belongs to an earlier run. */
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

function cap(text: string, chars: number): string {
	return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

function age(from: number, now: number): string {
	return formatElapsed(Math.max(0, now - from) / 1000);
}

function stateHealth(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe): StateHealth {
	if (read.kind === "missing") {
		return { kind: "unknown", reason: "no state file yet: the child is starting, or observation is off in it" };
	}

	if (read.kind === "unreadable") return { kind: "unknown", reason: `state file unreadable: ${read.reason}` };
	const state = read.state;

	if (state.updatedAt < child.startTime - EARLIER_RUN_SLACK_MS) {
		return { kind: "stale", reason: "written by an earlier run of this session", state };
	}

	if (state.state !== "exited" && !probe.isProcessAlive(state.pid)) {
		return { kind: "stale", reason: `process ${state.pid} ended without recording its exit`, state };
	}

	return { kind: "current", state };
}

/** "fixer [1a2b3c4d] (worker)", then the tree path when the view has one. */
function identity(child: ObservedChild): string {
	const agent = child.agent ? ` (${cap(child.agent, NAME_CHARS)})` : "";
	const path = child.place?.path ? ` · ${child.place.path}` : "";

	return `${cap(child.name, NAME_CHARS)} [${child.id}]${agent}${path}`;
}

/** The child's state when it is current: this run's file, written by a live process or recording its exit. */
export function currentChildState(
	child: ObservedChild,
	read: ChildStateRead,
	probe: ProcessProbe,
): ChildStateSnapshot | undefined {
	const health = stateHealth(child, read, probe);

	return health.kind === "current" ? health.state : undefined;
}

/** The flags after the mode: no-session, stale, and the stuck signs. */
function flags(child: ObservedChild, health: StateHealth, now: number): string[] {
	const list: string[] = [];

	if (child.noSession) list.push("no-session");

	if (health.kind === "stale") list.push("stale");

	if (health.kind === "current") list.push(...stuckSigns(health.state, now));

	return list;
}

/** The innermost running call: the one started last. */
function currentTool(state: ChildStateSnapshot): ChildRunningTool | undefined {
	return state.runningTools.reduce<ChildRunningTool | undefined>(
		(latest, tool) => (!latest || tool.startedAt >= latest.startedAt ? tool : latest),
		undefined,
	);
}

/**
 * One roster line: name, state and its age, the current tool and its age,
 * context use and flags.
 */
export function formatRosterLine(child: ObservedChild, read: ChildStateRead, clock: ObservationClock): string {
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

function runningLine(state: ChildStateSnapshot, now: number): string | undefined {
	const tool = currentTool(state);

	if (!tool) return undefined;
	const parent = tool.parentId ? state.runningTools.find((candidate) => candidate.id === tool.parentId) : undefined;
	const inside = parent ? ` (inside ${parent.name} ${parent.id}, running ${age(parent.startedAt, now)})` : "";
	const others = state.runningTools.length - (parent ? 2 : 1);
	const more = others > 0 ? ` · ${others} more running` : "";

	return `running: ${tool.name} ${cap(tool.args, RUNNING_ARGS_CHARS)} · ${age(tool.startedAt, now)}${inside}${more}`;
}

function contextLine(state: ChildStateSnapshot): string | undefined {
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

function recentCallsLine(state: ChildStateSnapshot): string | undefined {
	if (state.recentToolCalls.length === 0) return undefined;

	const calls = state.recentToolCalls.map((call) => {
		const duration = call.durationMs === undefined ? "" : ` ${(call.durationMs / 1000).toFixed(1)}s`;

		return `${call.name} ${cap(call.args, CALL_ARGS_CHARS)} ${call.isError ? "error" : "ok"}${duration}`;
	});

	return `last calls: ${calls.join("; ")}`;
}

/** The state line of a member whose member record says it has ended (ticket 13). */
function exitedLine(health: StateHealth, read: ChildStateRead, now: number): string | undefined {
	if (health.kind === "unknown") {
		const why = read.kind === "missing" ? "it wrote no state file" : health.reason;

		return `state: exited (its member record says so); no last known facts: ${why}`;
	}

	if (health.kind !== "stale") return undefined;
	const { state } = health;

	return `state: exited (${health.reason}); last known: ${STATE_LABELS[state.state]} for ${age(state.since, now)}`;
}

function stateLines(child: ObservedChild, health: StateHealth, read: ChildStateRead, now: number): string[] {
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

/**
 * The status digest, at most about 1 KB: state and its age, the running tool
 * with an argument preview and elapsed time, last activity, counts, context
 * use, the last calls, the last failure, the last output lines, and flags.
 * Older output lines are dropped first to stay within the size.
 */
export function formatStatusDigest(child: ObservedChild, read: ChildStateRead, clock: ObservationClock): string {
	const health = stateHealth(child, read, clock);
	const generation = health.kind === "unknown" ? "" : ` · generation ${health.state.generation}`;
	const mode = child.mode ? ` · ${child.mode}` : "";
	const alertsGoTo = child.place?.alertsGoTo;

	// ADR 0006, "Observation": alerts go only to the direct parent; a deeper observer is told it gets none.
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

/** The byte size of a steps view with `limit` records: 4 KiB up to the default, growing to 16 KiB at the largest limit. */
function stepsBytes(limit: number): number {
	return Math.max(DEFAULT_STEPS_BYTES, Math.floor((limit * MAX_STEPS_BYTES) / MAX_STEPS_LIMIT));
}

/**
 * Recent steps along the child's active branch, oldest first, newest kept: at
 * most `limit` records within the byte size for that limit, with a marker for
 * the older records left out. A `no-session` child writes no transcript, so it
 * gets its status digest instead.
 */
export function formatStepsView(
	child: ObservedChild,
	read: ChildStateRead,
	limit: number,
	clock: ObservationClock,
): string {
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

/** What the status digest depends on, apart from the clock: an equal value means an unchanged status. */
export function statusFingerprint(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe): string {
	const health = stateHealth(child, read, probe);
	const source = read.kind === "ok" ? read.raw : read.kind === "unreadable" ? read.reason : "";

	return `${health.kind}|${child.place?.exited === true}|${source}`;
}

/** What the steps view depends on: the status sources and the transcript's size and modification time. */
export function stepsFingerprint(child: ObservedChild, read: ChildStateRead, probe: ProcessProbe): string {
	let transcript = "none";

	try {
		const stats = statSync(child.sessionFile);
		transcript = `${stats.size}:${stats.mtimeMs}`;
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
	}

	return `${statusFingerprint(child, read, probe)}|${transcript}`;
}
