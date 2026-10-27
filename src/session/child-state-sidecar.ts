import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
	readJsonStringArray,
} from "./session-json.ts";

/**
 * Set to `1` to turn observation off: the parent registers no `subagent_status`
 * tool and a child writes no state file. Children inherit the parent's
 * environment, so setting it on the top-level session turns off the whole tree.
 */
export const PI_SUBAGENT_DISABLE_OBSERVATION = "PI_SUBAGENT_DISABLE_OBSERVATION";

/** Format version of the state file; a reader refuses any other. */
const CHILD_STATE_VERSION = 1;

/** File mode of the state file: it holds tool arguments, which can hold secrets. */
const CHILD_STATE_FILE_MODE = 0o600;

/**
 * Where the child's run is. `waiting-model` means a model request is in flight
 * with nothing streamed yet; `tools` means the model asked for tool calls and
 * the child runs them (the running list can be briefly empty between two
 * sequential calls); `reloading` is the gap between a `/reload` shutdown and the
 * next generation's start.
 */
const CHILD_RUN_STATES = [
	"starting",
	"waiting-model",
	"streaming",
	"tools",
	"idle",
	"compacting",
	"reloading",
	"exited",
] as const;

export type ChildRunState = (typeof CHILD_RUN_STATES)[number];

/** A tool call that has started and not finished. Nested calls name the call that made them. */
export interface ChildRunningTool {
	id: string;
	name: string;
	/** Argument preview, capped by the writer. */
	args: string;
	startedAt: number;
	parentId?: string;
}

/** A finished tool call. */
export interface ChildToolCallRecord {
	name: string;
	args: string;
	isError: boolean;
	endedAt: number;
	durationMs?: number;
	nested: boolean;
}

/** The latest failure: a tool error, or a model reply that ended with an error. */
export interface ChildStateError {
	/** The tool name, or `model` for a failed model reply. */
	source: string;
	message: string;
	at: number;
}

/**
 * The run of identical top-level calls that ends with the child's latest
 * top-level call. `same-result`: the same tool, the same full arguments and the
 * same result text, each succeeding. `same-failure`: the same tool and the same
 * full arguments, each failing, whatever the error text. `args` is the capped
 * preview of the arguments. Only the child's own top-level calls count: nested
 * calls, codemode scripts and the subagent tools never do, and messages the
 * runtime shows the child (a nudge) neither count nor reset it.
 */
export interface ChildCallStreak {
	kind: "same-result" | "same-failure";
	name: string;
	args: string;
	count: number;
}

/** Context use as Pi estimates it; tokens and percent are null right after a compaction. */
export interface ChildContextUse {
	tokens: number | null;
	window: number;
	percent: number | null;
}

/** An operator branch move that the session file cannot show until the next entry is written. */
export interface ChildBranchMove {
	leafId: string | null;
	at: number;
}

/**
 * What the child's runtime records about itself in `<session file>.state`.
 * Times are epoch milliseconds. Counts and lists belong to the generation:
 * a reload or a resume starts a new one.
 */
export interface ChildStateSnapshot {
	pid: number;
	generation: string;
	state: ChildRunState;
	since: number;
	updatedAt: number;
	lastActivityAt: number;
	turns: number;
	toolCalls: number;
	nestedToolCalls: number;
	runningTools: ChildRunningTool[];
	recentToolCalls: ChildToolCallRecord[];
	lastError?: ChildStateError;
	/** Absent before the first counted call and after a call that never counts. */
	callStreak?: ChildCallStreak;
	context?: ChildContextUse;
	thinkingLevel?: string;
	/** The last lines of the child's latest reply text; thinking is never recorded. */
	outputLines: string[];
	/** False for a `no-session` child, which writes no transcript. */
	transcript: boolean;
	branchMove?: ChildBranchMove;
}

/** The state file as a reader found it. `raw` is the file text, kept to detect a change. */
export type ChildStateRead =
	| { kind: "missing" }
	| { kind: "unreadable"; reason: string }
	| { kind: "ok"; raw: string; state: ChildStateSnapshot };

function getChildStateSidecarPath(sessionFile: string): string {
	return `${sessionFile}.state`;
}

/** Write the state through a temporary file, so a reader sees all of it or nothing. */
export function writeChildStateSidecar(sessionFile: string, snapshot: ChildStateSnapshot): void {
	const path = getChildStateSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporary, JSON.stringify({ version: CHILD_STATE_VERSION, ...snapshot }), {
		encoding: "utf8",
		mode: CHILD_STATE_FILE_MODE,
	});
	renameSync(temporary, path);
}

/** The child's state file, or why it cannot be used. Never throws for a missing or malformed file. */
export function readChildStateSidecar(sessionFile: string): ChildStateRead {
	const path = getChildStateSidecarPath(sessionFile);
	let raw: string;

	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };

		return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
	}

	let parsed: JsonValue;

	try {
		parsed = parseJson(raw);
	} catch (error) {
		return { kind: "unreadable", reason: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
	}

	if (!isJsonObject(parsed)) return { kind: "unreadable", reason: "not a JSON object" };

	if (parsed.version !== CHILD_STATE_VERSION) {
		return { kind: "unreadable", reason: `unsupported version ${JSON.stringify(parsed.version ?? null)}` };
	}

	try {
		return { kind: "ok", raw, state: decodeSnapshot(parsed) };
	} catch (error) {
		if (error instanceof MalformedChildState) return { kind: "unreadable", reason: error.message };

		throw error;
	}
}

function isChildRunState(value: string | undefined): value is ChildRunState {
	return CHILD_RUN_STATES.some((state) => state === value);
}

function decodeRunningTool(value: JsonValue | undefined): ChildRunningTool | undefined {
	if (!isJsonObject(value)) return undefined;
	const id = readJsonString(value.id);
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const startedAt = readJsonNumber(value.startedAt);

	if (id === undefined || name === undefined || args === undefined || startedAt === undefined) return undefined;
	const parentId = readJsonString(value.parentId);

	return parentId === undefined ? { id, name, args, startedAt } : { id, name, args, startedAt, parentId };
}

function decodeToolCall(value: JsonValue | undefined): ChildToolCallRecord | undefined {
	if (!isJsonObject(value)) return undefined;
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const isError = readJsonBoolean(value.isError);
	const endedAt = readJsonNumber(value.endedAt);
	const nested = readJsonBoolean(value.nested);

	if (name === undefined || args === undefined || isError === undefined || endedAt === undefined) return undefined;

	if (nested === undefined) return undefined;
	const durationMs = readJsonNumber(value.durationMs);

	return durationMs === undefined
		? { name, args, isError, endedAt, nested }
		: { name, args, isError, endedAt, durationMs, nested };
}

/** Every element decoded, or undefined when the value is not an array or one element is malformed. */
function decodeList<T>(value: JsonValue | undefined, decode: (element: JsonValue) => T | undefined): T[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const decoded: T[] = [];

	for (const element of value) {
		const item = decode(element);

		if (item === undefined) return undefined;
		decoded.push(item);
	}

	return decoded;
}

function decodeError(value: JsonValue | undefined): ChildStateError | undefined {
	if (!isJsonObject(value)) return undefined;
	const source = readJsonString(value.source);
	const message = readJsonString(value.message);
	const at = readJsonNumber(value.at);

	return source === undefined || message === undefined || at === undefined ? undefined : { source, message, at };
}

function decodeCallStreak(value: JsonValue | undefined): ChildCallStreak | undefined {
	if (!isJsonObject(value)) return undefined;
	const kind = value.kind === "same-result" || value.kind === "same-failure" ? value.kind : undefined;
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const count = readJsonNumber(value.count);

	if (kind === undefined || name === undefined || args === undefined || count === undefined) return undefined;

	return { kind, name, args, count };
}

function decodeContext(value: JsonValue | undefined): ChildContextUse | undefined {
	if (!isJsonObject(value)) return undefined;
	const window = readJsonNumber(value.window);

	if (window === undefined) return undefined;

	return { tokens: readJsonNumber(value.tokens) ?? null, window, percent: readJsonNumber(value.percent) ?? null };
}

function decodeBranchMove(value: JsonValue | undefined): ChildBranchMove | undefined {
	if (!isJsonObject(value)) return undefined;
	const at = readJsonNumber(value.at);

	if (at === undefined) return undefined;

	return { leafId: readJsonString(value.leafId) ?? null, at };
}

/** A state file that parses as JSON but lacks a required field. */
class MalformedChildState extends Error {}

function requiredNumber(record: JsonObject, field: string): number {
	const value = readJsonNumber(record[field]);

	if (value === undefined) throw new MalformedChildState(`field ${field} is missing or not a number`);

	return value;
}

function required<T>(value: T | undefined, field: string): T {
	if (value === undefined) throw new MalformedChildState(`field ${field} is missing or malformed`);

	return value;
}

/** The snapshot. Throws `MalformedChildState` naming the first required field that is missing or malformed. */
function decodeSnapshot(value: JsonObject): ChildStateSnapshot {
	const state = readJsonString(value.state);

	if (!isChildRunState(state)) throw new MalformedChildState(`unknown state ${JSON.stringify(value.state ?? null)}`);

	return {
		pid: requiredNumber(value, "pid"),
		generation: required(readJsonString(value.generation), "generation"),
		state,
		since: requiredNumber(value, "since"),
		updatedAt: requiredNumber(value, "updatedAt"),
		lastActivityAt: requiredNumber(value, "lastActivityAt"),
		turns: requiredNumber(value, "turns"),
		toolCalls: requiredNumber(value, "toolCalls"),
		nestedToolCalls: requiredNumber(value, "nestedToolCalls"),
		runningTools: required(decodeList(value.runningTools, decodeRunningTool), "runningTools"),
		recentToolCalls: required(decodeList(value.recentToolCalls, decodeToolCall), "recentToolCalls"),
		lastError: decodeError(value.lastError),
		callStreak: decodeCallStreak(value.callStreak),
		context: decodeContext(value.context),
		thinkingLevel: readJsonString(value.thinkingLevel),
		outputLines: required(readJsonStringArray(value.outputLines), "outputLines"),
		transcript: required(readJsonBoolean(value.transcript), "transcript"),
		branchMove: decodeBranchMove(value.branchMove),
	};
}
