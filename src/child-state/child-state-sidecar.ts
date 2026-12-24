import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { storedTitle } from "../jobs/command/job-title.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
	readJsonStringArray,
} from "../session/session-json.ts";
import { sessionSidecarPath } from "../session/session-sidecars.ts";

// WARNING: the form of foreground-bash-calls.ts's invocation nonce; any other marker reads as not movable.
const MOVABLE_INVOCATION = /^[0-9a-f]{32}$/;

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
	output?: string;
	outputAt?: number;
	outputRevision?: number;
	declaredLimitMs?: number;
	argsHash?: string;
	// WARNING: the invocation nonce, written only for a running bash call that pi-subagents' wrapper can move now; a file without it offers no move, and a move names it (review F3).
	movable?: string;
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

export interface ChildInterruptStop {
	name: string;
	args: string;
	ranMs: number;
}

export interface ChildInterrupt {
	letterId: string;
	at: number;
	stopped: ChildInterruptStop[];
	resumedAt?: number;
}

const CHILD_JOB_STATES = ["running", "exited", "stopped", "timed-out", "failed"] as const;

export type ChildJobState = (typeof CHILD_JOB_STATES)[number];

const CHILD_JOB_ID = /^j-[0-9a-f]{1,16}$/;

export interface ChildJob {
	id: string;
	title?: string;
	command: string;
	state: ChildJobState;
	startedAt: number;
	logPath: string;
	endedAt?: number;
	exitCode?: number | null;
	signal?: string;
	error?: string;
	output?: string;
	outputCut?: boolean;
	outputAt?: number;
	logCuts?: number;
	commandCut?: boolean;
	outputRevision?: number;
	timeLimitMs?: number;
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
	interrupt?: ChildInterrupt;
	jobs?: ChildJob[];
}

export type ChildStateRead =
	| { kind: "missing" }
	| { kind: "unreadable"; reason: string }
	| { kind: "ok"; raw: string; state: ChildStateSnapshot };

export function getChildStateSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "state");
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
	const tool: ChildRunningTool = { id, name, args, startedAt };
	const parentId = readJsonString(value.parentId);
	const output = readJsonString(value.output);
	const outputAt = readJsonNumber(value.outputAt);
	const outputRevision = readJsonNumber(value.outputRevision);
	const declaredLimitMs = readJsonNumber(value.declaredLimitMs);
	const argsHash = readJsonString(value.argsHash);

	if (parentId !== undefined) tool.parentId = parentId;

	if (output !== undefined) tool.output = output;

	if (outputAt !== undefined) tool.outputAt = outputAt;

	if (outputRevision !== undefined) tool.outputRevision = outputRevision;

	if (declaredLimitMs !== undefined && declaredLimitMs > 0) tool.declaredLimitMs = declaredLimitMs;

	if (argsHash !== undefined && argsHash !== "") tool.argsHash = argsHash;

	const movable = readJsonString(value.movable);

	if (movable !== undefined && MOVABLE_INVOCATION.test(movable)) tool.movable = movable;

	return tool satisfies ChildRunningTool | undefined;
}

function decodeInterruptStop(value: JsonValue) {
	if (!isJsonObject(value)) return undefined;
	const name = readJsonString(value.name);
	const args = readJsonString(value.args);
	const ranMs = readJsonNumber(value.ranMs);

	return (
		name === undefined || args === undefined || ranMs === undefined ? undefined : { name, args, ranMs }
	) satisfies ChildInterruptStop | undefined;
}

function decodeInterrupt(value: JsonValue | undefined) {
	if (!isJsonObject(value)) return undefined;
	const letterId = readJsonString(value.letterId);
	const at = readJsonNumber(value.at);
	const stopped = decodeList(value.stopped, decodeInterruptStop);

	if (letterId === undefined || at === undefined || stopped === undefined) return undefined;
	const resumedAt = readJsonNumber(value.resumedAt);

	return (resumedAt === undefined ? { letterId, at, stopped } : { letterId, at, stopped, resumedAt }) satisfies
		| ChildInterrupt
		| undefined;
}

function isChildJobState(value: string | undefined): value is ChildJobState {
	return CHILD_JOB_STATES.some((state) => state === value);
}

function decodeJob(value: JsonValue) {
	if (!isJsonObject(value)) return undefined;
	const id = readJsonString(value.id);
	const command = readJsonString(value.command);
	const state = readJsonString(value.state);
	const startedAt = readJsonNumber(value.startedAt);
	const logPath = readJsonString(value.logPath);

	if (id === undefined || !CHILD_JOB_ID.test(id) || command === undefined || !isChildJobState(state)) return undefined;

	if (startedAt === undefined || logPath === undefined) return undefined;
	const job: ChildJob = { id, command, state, startedAt, logPath };
	const title = readJsonString(value.title);
	const endedAt = readJsonNumber(value.endedAt);
	const exitCode = value.exitCode === null ? null : readJsonNumber(value.exitCode);
	const signal = readJsonString(value.signal);
	const error = readJsonString(value.error);
	const output = readJsonString(value.output);
	const outputAt = readJsonNumber(value.outputAt);
	const logCuts = readJsonNumber(value.logCuts);
	const commandCut = readJsonBoolean(value.commandCut);
	const outputCut = readJsonBoolean(value.outputCut);
	const outputRevision = readJsonNumber(value.outputRevision);
	const timeLimitMs = readJsonNumber(value.timeLimitMs);

	const kept = title === undefined ? undefined : storedTitle(title);

	if (kept !== undefined) job.title = kept;

	if (endedAt !== undefined) job.endedAt = endedAt;

	if (exitCode !== undefined) job.exitCode = exitCode;

	if (signal !== undefined) job.signal = signal;

	if (error !== undefined) job.error = error;

	if (output !== undefined) job.output = output;

	if (outputCut !== undefined) job.outputCut = outputCut;

	if (outputAt !== undefined) job.outputAt = outputAt;

	if (logCuts !== undefined) job.logCuts = logCuts;

	if (commandCut !== undefined) job.commandCut = commandCut;

	if (outputRevision !== undefined) job.outputRevision = outputRevision;

	if (timeLimitMs !== undefined && timeLimitMs > 0) job.timeLimitMs = timeLimitMs;

	return job satisfies ChildJob | undefined;
}

function decodeJobs(value: JsonValue | undefined) {
	if (!Array.isArray(value)) return undefined;

	return value.flatMap((element) => decodeJob(element) ?? []) satisfies ChildJob[] | undefined;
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

	const snapshot: ChildStateSnapshot = {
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
		outputLines: required(readJsonStringArray(value.outputLines), "outputLines"),
		transcript: required(readJsonBoolean(value.transcript), "transcript"),
	};

	const lastError = decodeError(value.lastError);
	const callStreak = decodeCallStreak(value.callStreak);
	const context = decodeContext(value.context);
	const thinkingLevel = readJsonString(value.thinkingLevel);
	const branchMove = decodeBranchMove(value.branchMove);
	const interrupt = decodeInterrupt(value.interrupt);
	const jobs = decodeJobs(value.jobs);

	if (lastError) snapshot.lastError = lastError;

	if (callStreak) snapshot.callStreak = callStreak;

	if (context) snapshot.context = context;

	if (thinkingLevel !== undefined) snapshot.thinkingLevel = thinkingLevel;

	if (branchMove) snapshot.branchMove = branchMove;

	if (interrupt) snapshot.interrupt = interrupt;

	if (jobs && jobs.length > 0) snapshot.jobs = jobs;

	return snapshot;
}
