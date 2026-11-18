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

export const PI_SUBAGENT_DISABLE_OBSERVATION = "PI_SUBAGENT_DISABLE_OBSERVATION";

const CHILD_STATE_VERSION = 1;

const CHILD_STATE_FILE_MODE = 0o600;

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

export interface ChildRunningTool {
	id: string;
	name: string;
	args: string;
	startedAt: number;
	parentId?: string;
}

export interface ChildToolCallRecord {
	name: string;
	args: string;
	isError: boolean;
	endedAt: number;
	durationMs?: number;
	nested: boolean;
}

export interface ChildStateError {
	source: string;
	message: string;
	at: number;
}

export interface ChildCallStreak {
	kind: "same-result" | "same-failure";
	name: string;
	args: string;
	count: number;
}

export interface ChildContextUse {
	tokens: number | null;
	window: number;
	percent: number | null;
}

export interface ChildBranchMove {
	leafId: string | null;
	at: number;
}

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
	callStreak?: ChildCallStreak;
	context?: ChildContextUse;
	thinkingLevel?: string;
	outputLines: string[];
	transcript: boolean;
	branchMove?: ChildBranchMove;
}

export type ChildStateRead =
	| { kind: "missing" }
	| { kind: "unreadable"; reason: string }
	| { kind: "ok"; raw: string; state: ChildStateSnapshot };

function getChildStateSidecarPath(sessionFile: string) {
	return `${sessionFile}.state`;
}

export function writeChildStateSidecar(sessionFile: string, snapshot: ChildStateSnapshot) {
	const path = getChildStateSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporary, JSON.stringify({ version: CHILD_STATE_VERSION, ...snapshot }), {
		encoding: "utf8",
		mode: CHILD_STATE_FILE_MODE,
	});
	renameSync(temporary, path);
}

export function readChildStateSidecar(sessionFile: string) {
	const path = getChildStateSidecarPath(sessionFile);
	let raw: string;

	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { kind: "missing" } satisfies ChildStateRead;

		return {
			kind: "unreadable",
			reason: error instanceof Error ? error.message : String(error),
		} satisfies ChildStateRead;
	}

	let parsed: JsonValue;

	try {
		parsed = parseJson(raw);
	} catch (error) {
		return {
			kind: "unreadable",
			reason: `not JSON: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies ChildStateRead;
	}

	if (!isJsonObject(parsed)) return { kind: "unreadable", reason: "not a JSON object" } satisfies ChildStateRead;

	if (parsed.version !== CHILD_STATE_VERSION) {
		return {
			kind: "unreadable",
			reason: `unsupported version ${JSON.stringify(parsed.version ?? null)}`,
		} satisfies ChildStateRead;
	}

	try {
		return { kind: "ok", raw, state: decodeSnapshot(parsed) } satisfies ChildStateRead;
	} catch (error) {
		if (error instanceof MalformedChildState)
			return { kind: "unreadable", reason: error.message } satisfies ChildStateRead;

		throw error;
	}
}

function isChildRunState(value: string | undefined): value is ChildRunState {
	return CHILD_RUN_STATES.some((state) => state === value);
}

function decodeRunningTool(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const id = readJsonString(value.id);
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const startedAt = readJsonNumber(value.startedAt);

	if (id === undefined || name === undefined || args === undefined || startedAt === undefined) return undefined;
	const parentId = readJsonString(value.parentId);

	return (parentId === undefined ? { id, name, args, startedAt } : { id, name, args, startedAt, parentId }) satisfies
		| ChildRunningTool
		| undefined;
}

function decodeToolCall(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const isError = readJsonBoolean(value.isError);
	const endedAt = readJsonNumber(value.endedAt);
	const nested = readJsonBoolean(value.nested);

	if (name === undefined || args === undefined || isError === undefined || endedAt === undefined) return undefined;

	if (nested === undefined) return undefined;
	const durationMs = readJsonNumber(value.durationMs);

	return (
		durationMs === undefined
			? { name, args, isError, endedAt, nested }
			: { name, args, isError, endedAt, durationMs, nested }
	) satisfies ChildToolCallRecord | undefined;
}

function decodeList<T>(value: JsonValue | undefined, decode: (element: JsonValue) => T | undefined) {
	if (!Array.isArray(value)) return undefined;
	const decoded: T[] = [];

	for (const element of value) {
		const item = decode(element);

		if (item === undefined) return undefined;
		decoded.push(item);
	}

	return decoded satisfies T[] | undefined;
}

function decodeError(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const source = readJsonString(value.source);
	const message = readJsonString(value.message);
	const at = readJsonNumber(value.at);

	return (
		source === undefined || message === undefined || at === undefined ? undefined : { source, message, at }
	) satisfies ChildStateError | undefined;
}

function decodeCallStreak(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const kind = value.kind === "same-result" || value.kind === "same-failure" ? value.kind : undefined;
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const count = readJsonNumber(value.count);

	if (kind === undefined || name === undefined || args === undefined || count === undefined) return undefined;

	return { kind, name, args, count } satisfies ChildCallStreak | undefined;
}

function decodeContext(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const window = readJsonNumber(value.window);

	if (window === undefined) return undefined;

	return {
		tokens: readJsonNumber(value.tokens) ?? null,
		window,
		percent: readJsonNumber(value.percent) ?? null,
	} satisfies ChildContextUse | undefined;
}

function decodeBranchMove(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const at = readJsonNumber(value.at);

	if (at === undefined) return undefined;

	return { leafId: readJsonString(value.leafId) ?? null, at } satisfies ChildBranchMove | undefined;
}

class MalformedChildState extends Error {}

function requiredNumber(record: JsonObject, field: string) {
	const value = readJsonNumber(record[field]);

	if (value === undefined) throw new MalformedChildState(`field ${field} is missing or not a number`);

	return value;
}

function required<T>(value: T | undefined, field: string) {
	if (value === undefined) throw new MalformedChildState(`field ${field} is missing or malformed`);

	return value satisfies T;
}

function decodeSnapshot(value: JsonObject) {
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
	} satisfies ChildStateSnapshot;
}
