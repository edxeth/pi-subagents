import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { storedTitle } from "../jobs/command/job-title.ts";
import { INVOCATION } from "../jobs/foreground-bash-calls.ts";
import { JOB_ID } from "../jobs/log/job-log-place.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
	readJsonStringArray,
	readPositiveJsonNumber,
} from "../session/session-json.ts";
import { readSidecar, replaceSidecar, sessionSidecarPath } from "../session/session-sidecars.ts";

const CHILD_STATE_VERSION = 1;

const CHILD_STATE_FILE_MODE = 0o600;

export const RECORDED_COMMAND_BYTES = 2048;

export const RECORDED_FINISHED_JOBS = 5;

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
	// WARNING: new at every session start, a reload included: the parent's alerts take a new one as a new run to report on.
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

	mkdirSync(dirname(path), { recursive: true });
	replaceSidecar(path, JSON.stringify({ version: CHILD_STATE_VERSION, ...snapshot }), CHILD_STATE_FILE_MODE);
}

function unreadable(reason: string) {
	return { kind: "unreadable", reason } satisfies ChildStateRead;
}

export function readChildStateSidecar(sessionFile: string) {
	let raw: string | undefined;

	try {
		raw = readSidecar(getChildStateSidecarPath(sessionFile));
	} catch (error) {
		return unreadable(error instanceof Error ? error.message : String(error));
	}

	if (raw === undefined) return { kind: "missing" } satisfies ChildStateRead;
	let parsed: JsonValue;

	try {
		parsed = parseJson(raw);
	} catch (error) {
		return unreadable(`not JSON: ${error instanceof Error ? error.message : String(error)}`);
	}

	if (!isJsonObject(parsed)) return unreadable("not a JSON object");

	if (parsed.version !== CHILD_STATE_VERSION) {
		return unreadable(`unsupported version ${JSON.stringify(parsed.version ?? null)}`);
	}

	const state = decodeFields(parsed, SNAPSHOT);

	if (!isComplete(state, SNAPSHOT)) return unreadable(malformedReason(parsed, state));

	return { kind: "ok", raw, state } satisfies ChildStateRead;
}

type Decode<T> = (value: JsonValue | undefined) => T | undefined;

type Decoders<T> = { [K in keyof T]-?: Decode<T[K]> };

type OptionalKey<T> = { [K in keyof T]-?: undefined extends T[K] ? K : never }[keyof T];

// WARNING: typed over the record's own fields: a field added to a record above does not compile without its decoder here.
interface RecordFields<T> {
	required: Decoders<Omit<T, OptionalKey<T>>>;
	optional: Decoders<Pick<T, OptionalKey<T>>>;
}

type DecodedFields<T> = Partial<Omit<T, OptionalKey<T>>> & Partial<Pick<T, OptionalKey<T>>>;

function decodeEach<T>(value: JsonObject, decoders: Decoders<T>) {
	const decoded: Partial<T> = {};

	for (const field in decoders) {
		const read = decoders[field](value[field]);

		if (read !== undefined) decoded[field] = read;
	}

	return decoded;
}

function decodeFields<T>(value: JsonObject, fields: RecordFields<T>) {
	return { ...decodeEach(value, fields.required), ...decodeEach(value, fields.optional) } satisfies DecodedFields<T>;
}

function isComplete<T>(record: DecodedFields<T>, fields: RecordFields<T>): record is DecodedFields<T> & T {
	return Object.keys(fields.required).every((field) => field in record);
}

function recordOf<T>(fields: RecordFields<T>) {
	return (value: JsonValue | undefined) => {
		if (!isJsonObject(value)) return undefined;
		const record = decodeFields(value, fields);

		return isComplete(record, fields) ? record : undefined;
	};
}

function oneOf<const T extends string>(names: readonly T[]) {
	return (value: JsonValue | undefined) => names.find((name) => name === value);
}

function matching(pattern: RegExp) {
	return (value: JsonValue | undefined) => {
		const text = readJsonString(value);

		return text !== undefined && pattern.test(text) ? text : undefined;
	};
}

function listOf<T>(decode: Decode<T>) {
	return (value: JsonValue | undefined) => {
		if (!Array.isArray(value)) return undefined;
		const decoded = value.flatMap((element) => decode(element) ?? []);

		return decoded.length === value.length ? decoded : undefined;
	};
}

const numberOrNull = (value: JsonValue | undefined) => readJsonNumber(value) ?? null;

const readRunningTool = recordOf<ChildRunningTool>({
	required: { id: readJsonString, name: readJsonString, args: readJsonString, startedAt: readJsonNumber },
	optional: {
		parentId: readJsonString,
		output: readJsonString,
		outputAt: readJsonNumber,
		outputRevision: readJsonNumber,
		declaredLimitMs: readPositiveJsonNumber,
		argsHash: (value) => readJsonString(value) || undefined,
		movable: matching(INVOCATION),
	},
});

const readToolCall = recordOf<ChildToolCallRecord>({
	required: {
		name: readJsonString,
		args: readJsonString,
		isError: readJsonBoolean,
		endedAt: readJsonNumber,
		nested: readJsonBoolean,
	},
	optional: { durationMs: readJsonNumber },
});

const readInterruptStop = recordOf<ChildInterruptStop>({
	required: { name: readJsonString, args: readJsonString, ranMs: readJsonNumber },
	optional: {},
});

const readJob = recordOf<ChildJob>({
	required: {
		id: matching(JOB_ID),
		command: readJsonString,
		state: oneOf(CHILD_JOB_STATES),
		startedAt: readJsonNumber,
		logPath: readJsonString,
	},
	optional: {
		title(value) {
			const title = readJsonString(value);

			return title === undefined ? undefined : storedTitle(title);
		},
		endedAt: readJsonNumber,
		exitCode: (value) => (value === null ? null : readJsonNumber(value)),
		signal: readJsonString,
		error: readJsonString,
		output: readJsonString,
		outputCut: readJsonBoolean,
		outputAt: readJsonNumber,
		logCuts: readJsonNumber,
		commandCut: readJsonBoolean,
		outputRevision: readJsonNumber,
		timeLimitMs: readPositiveJsonNumber,
	},
});

const SNAPSHOT: RecordFields<ChildStateSnapshot> = {
	required: {
		state: oneOf(CHILD_RUN_STATES),
		pid: readJsonNumber,
		generation: readJsonString,
		since: readJsonNumber,
		updatedAt: readJsonNumber,
		lastActivityAt: readJsonNumber,
		turns: readJsonNumber,
		toolCalls: readJsonNumber,
		nestedToolCalls: readJsonNumber,
		runningTools: listOf(readRunningTool),
		recentToolCalls: listOf(readToolCall),
		outputLines: readJsonStringArray,
		transcript: readJsonBoolean,
	},
	optional: {
		lastError: recordOf<ChildStateError>({
			required: { source: readJsonString, message: readJsonString, at: readJsonNumber },
			optional: {},
		}),
		callStreak: recordOf<ChildCallStreak>({
			required: {
				kind: oneOf(["same-result", "same-failure"]),
				name: readJsonString,
				args: readJsonString,
				count: readJsonNumber,
			},
			optional: {},
		}),
		context: recordOf<ChildContextUse>({
			required: { tokens: numberOrNull, window: readJsonNumber, percent: numberOrNull },
			optional: {},
		}),
		thinkingLevel: readJsonString,
		branchMove: recordOf<ChildBranchMove>({
			required: { leafId: (value) => readJsonString(value) ?? null, at: readJsonNumber },
			optional: {},
		}),
		interrupt: recordOf<ChildInterrupt>({
			required: { letterId: readJsonString, at: readJsonNumber, stopped: listOf(readInterruptStop) },
			optional: { resumedAt: readJsonNumber },
		}),
		// WARNING: a malformed job is dropped alone: the child's other jobs and state still count.
		jobs(value) {
			const jobs = Array.isArray(value) ? value.flatMap((job) => readJob(job) ?? []) : [];

			return jobs.length > 0 ? jobs : undefined;
		},
	},
};

function malformedReason(value: JsonObject, decoded: Partial<ChildStateSnapshot>) {
	if (decoded.state === undefined) return `unknown state ${JSON.stringify(value.state ?? null)}`;

	for (const [field, decode] of Object.entries(SNAPSHOT.required)) {
		if (field in decoded) continue;

		return `field ${field} is missing or ${decode === readJsonNumber ? "not a number" : "malformed"}`;
	}

	return "a field is malformed";
}
