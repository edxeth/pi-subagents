import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { type LogEnd, readLogEnd } from "../runtime/background-job-log.ts";
import { type BackgroundJob, listJobs, subscribeJobOutput, subscribeJobs } from "../runtime/background-jobs.ts";
import { movableCallIds, subscribeForegroundCalls } from "../runtime/foreground-bash-calls.ts";
import { EXEC_COMMAND_TOOL_NAME, PI_SUBAGENTS_TOOL_NAMES } from "../tools/tool-names.ts";
import { createCallStreakCounter } from "./child-call-streak.ts";
import { declaredCallLimitMs } from "./declared-call-limit.ts";
import {
	type ChildJob,
	type ChildRunningTool,
	type ChildRunState,
	type ChildStateSnapshot,
	PI_SUBAGENT_DISABLE_OBSERVATION,
	writeChildStateSidecar,
} from "./child-state-sidecar.ts";
import { isJsonObject, type JsonValue, readJsonString } from "./session-json.ts";

const STATE_WRITE_INTERVAL_MS = 500;

const RECENT_TOOL_CALLS = 3;

const OUTPUT_LINES = 5;

const PREVIEW_CHARS = 200;

const RUNNING_ARGS_BYTES = 2048;

const OUTPUT_TAIL_BYTES = 2048;

const CUT_MARK = "…";

const FINISHED_JOBS = 5;

const OWN_TOOL_NAMES: ReadonlySet<string> = new Set([...PI_SUBAGENTS_TOOL_NAMES, EXEC_COMMAND_TOOL_NAME]);

export interface ChildJobSource {
	list: () => BackgroundJob[];
	subscribe: (listener: () => void) => () => void;
}

const SESSION_JOBS: ChildJobSource = {
	list: listJobs,
	subscribe: (listener) => {
		const stopStates = subscribeJobs(listener);
		const stopOutput = subscribeJobOutput(listener);

		return () => {
			stopStates();
			stopOutput();
		};
	},
};

interface JobOutputRead {
	key: string;
	output: LogEnd | undefined;
}

function readJobLogEnd(job: BackgroundJob) {
	try {
		return readLogEnd(job.logPath, OUTPUT_TAIL_BYTES, job.state !== "running");
	} catch {
		return undefined;
	}
}

function createJobRecorder(source: ChildJobSource) {
	const outputs = new Map<string, JobOutputRead>();
	// WARNING: keep the jobs seen here: the registry forgets them at session end (stopAllJobs), before the last write.
	const seen = new Map<string, BackgroundJob>();

	const outputOf = (job: BackgroundJob) => {
		const key = `${job.state}@${job.outputRevision ?? 0}`;
		const known = outputs.get(job.id);

		if (known?.key === key) return known.output;
		const end = readJobLogEnd(job);
		const output = end === undefined || end.text === "" ? undefined : end;
		outputs.set(job.id, { key, output });

		return output;
	};

	const record = (job: BackgroundJob) => {
		const command = headBytes(job.command, RUNNING_ARGS_BYTES);

		const recorded: ChildJob = {
			id: job.id,
			command,
			state: job.state,
			startedAt: job.startedAt,
			logPath: job.logPath,
		};

		if (command !== job.command) recorded.commandCut = true;

		if (job.title !== undefined) recorded.title = job.title;

		const output = outputOf(job);

		if (job.endedAt !== undefined) recorded.endedAt = job.endedAt;

		if (job.exitCode !== undefined) recorded.exitCode = job.exitCode;

		if (job.signal !== undefined) recorded.signal = job.signal;

		if (job.error !== undefined) recorded.error = job.error;

		if (output !== undefined) recorded.output = output.text;

		if (output?.cut) recorded.outputCut = true;

		if (job.outputAt !== undefined) recorded.outputAt = job.outputAt;

		if (job.outputRevision !== undefined) recorded.outputRevision = job.outputRevision;

		if (job.logCuts > 0) recorded.logCuts = job.logCuts;

		return recorded;
	};

	const note = () => {
		for (const job of source.list()) seen.set(job.id, job);
	};

	const recordAll = () => {
		note();
		const jobs = [...seen.values()];
		const running = jobs.filter((job) => job.state === "running").toSorted((a, b) => a.startedAt - b.startedAt);

		const finished = jobs
			.filter((job) => job.state !== "running")
			.toSorted((a, b) => (b.endedAt ?? 0) - (a.endedAt ?? 0))
			.slice(0, FINISHED_JOBS);

		const kept = [...running, ...finished];
		const keptIds = new Set(kept.map((job) => job.id));

		for (const id of outputs.keys()) if (!keptIds.has(id)) outputs.delete(id);

		for (const id of seen.keys()) if (!keptIds.has(id)) seen.delete(id);

		return kept.map(record);
	};

	return { note, recordAll };
}

declare global {
	var piSubagentsChildStateGenerationV1: number | undefined;
}

type ChildInterrupt = NonNullable<ChildStateSnapshot["interrupt"]>;

const interruptRecorders = new WeakMap<ExtensionAPI, (interrupt: ChildInterrupt) => void>();

export function recordChildInterrupt(pi: ExtensionAPI, interrupt: ChildInterrupt) {
	interruptRecorders.get(pi)?.(interrupt);
}

const stateFlushers = new WeakMap<ExtensionAPI, () => void>();

const callStarts = new WeakMap<ExtensionAPI, (callId: string) => number | undefined>();

// WARNING: the start this file records for a running call, which the parent's overlay saw and names in a move's target (review F3); undefined without a recorder or for a call that is not running.
export function recordedCallStart(pi: ExtensionAPI, callId: string) {
	return callStarts.get(pi)?.(callId);
}

export function flushChildState(pi: ExtensionAPI) {
	try {
		stateFlushers.get(pi)?.();
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		console.error(`[pi-subagents] writing the child's state file before the forced exit failed: ${reason}`);
	}
}

function preview(text: string) {
	const line = text.replace(/\s+/g, " ").trim();

	return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
}

function headBytes(text: string, bytes: number) {
	const encoded = Buffer.from(text);

	if (encoded.length <= bytes) return text;
	let end = bytes - Buffer.byteLength(CUT_MARK);

	while (end > 0 && (encoded[end] & 0xc0) === 0x80) end--;

	return `${encoded.subarray(0, end).toString()}${CUT_MARK}`;
}

function tailBytes(text: string, bytes: number) {
	const encoded = Buffer.from(text);

	if (encoded.length <= bytes) return text;
	let start = encoded.length - (bytes - Buffer.byteLength(CUT_MARK));

	while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start++;

	return `${CUT_MARK}${encoded.subarray(start).toString()}`;
}

function resultText(result: JsonValue | undefined) {
	if (!isJsonObject(result) || !Array.isArray(result.content)) return "";

	return result.content
		.filter(isJsonObject)
		.filter((block) => block.type === "text")
		.map((block) => readJsonString(block.text) ?? "")
		.join(" ");
}

function nextGeneration() {
	globalThis.piSubagentsChildStateGenerationV1 = (globalThis.piSubagentsChildStateGenerationV1 ?? 0) + 1;

	return `${process.pid}.${globalThis.piSubagentsChildStateGenerationV1}`;
}

function initialSnapshot(now: number) {
	const snapshot: ChildStateSnapshot = {
		pid: process.pid,
		generation: nextGeneration(),
		state: "starting",
		since: now,
		updatedAt: now,
		lastActivityAt: now,
		turns: 0,
		toolCalls: 0,
		nestedToolCalls: 0,
		runningTools: [],
		recentToolCalls: [],
		outputLines: [],
		transcript: false,
	};

	return snapshot;
}

export function installChildStateRecorder(
	pi: ExtensionAPI,
	env: NodeJS.ProcessEnv = process.env,
	jobSource: ChildJobSource = SESSION_JOBS,
) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || env[PI_SUBAGENT_DISABLE_OBSERVATION] === "1") return;
	const path = sessionFile;
	let snapshot = initialSnapshot(Date.now());
	let streaks = createCallStreakCounter();
	const running = new Map<string, ChildRunningTool>();
	const toolRunCalls = new Set<string>();
	let inRun = false;
	let lastWriteAt = Number.NEGATIVE_INFINITY;
	let pendingWrite: ReturnType<typeof setTimeout> | undefined;
	const recordJobs = createJobRecorder(jobSource);
	let stopJobEvents: (() => void) | undefined;
	let stopCallEvents: (() => void) | undefined;

	const writeNow = () => {
		clearTimeout(pendingWrite);
		pendingWrite = undefined;
		lastWriteAt = Date.now();
		snapshot.updatedAt = lastWriteAt;
		const movable = movableCallIds();

		for (const tool of running.values()) {
			if (movable.has(tool.id)) tool.movable = true;
			else delete tool.movable;
		}

		snapshot.runningTools = [...running.values()];
		const jobs = recordJobs.recordAll();

		if (jobs.length > 0) snapshot.jobs = jobs;
		else delete snapshot.jobs;
		writeChildStateSidecar(path, snapshot);
	};

	let stopped = false;

	const writeLater = () => {
		try {
			writeNow();
		} catch {
			stopped = true;
		}
	};

	const scheduleWrite = () => {
		if (stopped) return;

		if (pendingWrite) return;
		const wait = lastWriteAt + STATE_WRITE_INTERVAL_MS - Date.now();

		if (wait <= 0) {
			writeNow();

			return;
		}

		pendingWrite = setTimeout(writeLater, wait);
		pendingWrite.unref();
	};

	const touch = (state?: ChildRunState, activity = true) => {
		const now = Date.now();

		if (activity) snapshot.lastActivityAt = now;

		if (state && state !== snapshot.state) {
			snapshot.state = state;
			snapshot.since = now;
		}

		scheduleWrite();
	};

	stateFlushers.set(pi, writeNow);
	callStarts.set(pi, (callId) => running.get(callId)?.startedAt);
	let closed = false;

	interruptRecorders.set(pi, (interrupt) => {
		snapshot.interrupt = interrupt;

		if (!stopped) writeLater();
	});

	const recordContext = (ctx: ExtensionContext) => {
		const usage = ctx.getContextUsage();

		if (usage) snapshot.context = { tokens: usage.tokens, window: usage.contextWindow, percent: usage.percent };
	};

	pi.on("session_start", (_event, ctx) => {
		clearTimeout(pendingWrite);
		pendingWrite = undefined;
		running.clear();
		toolRunCalls.clear();
		inRun = false;
		snapshot = initialSnapshot(Date.now());
		streaks = createCallStreakCounter();
		snapshot.transcript = ctx.sessionManager.getSessionFile() !== undefined;
		snapshot.thinkingLevel = pi.getThinkingLevel();
		const leafId = ctx.sessionManager.getLeafId();

		if (leafId !== (ctx.sessionManager.getEntries().at(-1)?.id ?? null)) {
			snapshot.branchMove = { leafId, at: Date.now() };
		}

		recordContext(ctx);
		closed = false;
		stopJobEvents?.();
		stopJobEvents = jobSource.subscribe(() => {
			// WARNING: called inside job cleanup (stopAllJobs); a failed write must never throw into it.
			try {
				recordJobs.note();

				if (closed) {
					if (!stopped) writeLater();
				} else touch(undefined, false);
			} catch {
				stopped = true;
			}
		});
		stopCallEvents?.();
		stopCallEvents = subscribeForegroundCalls(() => {
			// WARNING: called inside the bash wrapper; a failed write must never throw into the call.
			try {
				if (!closed) touch(undefined, false);
			} catch {
				stopped = true;
			}
		});
		writeNow();
	});

	pi.on("agent_start", () => {
		inRun = true;
		toolRunCalls.clear();
		touch("waiting-model", false);
	});

	pi.on("turn_start", () => {
		snapshot.turns += 1;
		touch("waiting-model", false);
	});

	pi.on("message_start", (event) => {
		if (event.message.role === "assistant") touch("streaming");
	});

	pi.on("message_update", () => touch());

	pi.on("message_end", (event, ctx) => {
		const message = event.message;

		if (message.role !== "assistant") return;

		const lines = message.content
			.flatMap((block) => (block.type === "text" ? [block.text] : []))
			.join("\n")
			.split("\n")
			.map(preview)
			.filter((line) => line.length > 0);

		if (lines.length > 0) snapshot.outputLines = lines.slice(-OUTPUT_LINES);

		if (message.stopReason === "error") {
			snapshot.lastError = { source: "model", message: preview(message.errorMessage ?? "error"), at: Date.now() };
		}

		recordContext(ctx);
		touch(message.content.some((block) => block.type === "toolCall") ? "tools" : undefined);
	});

	pi.on("tool_execution_start", (event) => {
		const fullArgs = JSON.stringify(event.args ?? {});

		const tool: ChildRunningTool = {
			id: event.toolCallId,
			name: event.toolName,
			args: headBytes(fullArgs, RUNNING_ARGS_BYTES),
			startedAt: Date.now(),
			argsHash: createHash("sha256").update(fullArgs).digest("hex"),
		};

		const declaredLimitMs = declaredCallLimitMs(event.toolName, event.args);

		if (declaredLimitMs !== undefined) tool.declaredLimitMs = declaredLimitMs;

		const ranByTool = event.parentToolCallId !== undefined && toolRunCalls.has(event.parentToolCallId);

		if (ranByTool || OWN_TOOL_NAMES.has(event.toolName)) toolRunCalls.add(event.toolCallId);

		if (event.parentToolCallId !== undefined) {
			tool.parentId = event.parentToolCallId;

			if (!ranByTool) snapshot.nestedToolCalls += 1;
		}

		streaks.started(event.toolCallId, event.args, event.parentToolCallId);
		running.set(event.toolCallId, tool);

		if (!ranByTool) snapshot.toolCalls += 1;
		touch("tools");
	});

	pi.on("tool_execution_update", (event) => {
		const tool = running.get(event.toolCallId);

		if (!tool) return;
		const text = resultText(event.partialResult);

		if (text === "") return;
		// WARNING: an update whose 2 KB tail equals the last one can still be new output; never skip it.
		tool.output = tailBytes(text, OUTPUT_TAIL_BYTES);
		tool.outputAt = Date.now();
		tool.outputRevision = (tool.outputRevision ?? 0) + 1;
		touch();
	});

	pi.on("tool_execution_end", (event) => {
		const now = Date.now();
		const started = running.get(event.toolCallId);

		if (!started) return;
		running.delete(event.toolCallId);

		const call = {
			name: event.toolName,
			args: preview(started.args),
			isError: event.isError,
			endedAt: now,
			nested: event.parentToolCallId !== undefined,
		};

		snapshot.recentToolCalls = [
			...snapshot.recentToolCalls,
			event.durationMs === undefined ? call : { ...call, durationMs: event.durationMs },
		].slice(-RECENT_TOOL_CALLS);

		snapshot.callStreak = streaks.finished({
			id: event.toolCallId,
			name: event.toolName,
			argsPreview: call.args,
			isError: event.isError,
			resultContent: isJsonObject(event.result) ? event.result.content : undefined,
			parentId: event.parentToolCallId,
		});

		if (event.isError) {
			snapshot.lastError = { source: event.toolName, message: preview(resultText(event.result)), at: now };
		}

		touch();
	});

	pi.on("agent_end", (_event, ctx) => {
		inRun = false;
		running.clear();
		recordContext(ctx);
		touch("idle");
	});

	pi.on("session_before_compact", () => touch("compacting"));

	const endCompaction = (ctx: ExtensionContext) => {
		recordContext(ctx);
		touch(inRun ? "waiting-model" : "idle");
	};

	pi.on("session_compact", (_event, ctx) => endCompaction(ctx));
	pi.on("session_compact_failed", (_event, ctx) => endCompaction(ctx));

	pi.on("thinking_level_select", (event) => {
		snapshot.thinkingLevel = event.level;
		touch();
	});

	pi.on("session_tree", (event) => {
		snapshot.branchMove = { leafId: event.newLeafId, at: Date.now() };
		touch();
	});

	pi.on("session_shutdown", (event) => {
		const now = Date.now();
		snapshot.state = event.reason === "reload" ? "reloading" : "exited";
		snapshot.since = now;
		snapshot.lastActivityAt = now;
		running.clear();
		stopCallEvents?.();
		stopCallEvents = undefined;

		// WARNING: a quitting child stops its jobs during or after this event; each job's end is still written at once.
		if (event.reason === "reload") {
			stopJobEvents?.();
			stopJobEvents = undefined;
		} else closed = true;
		writeNow();
	});
}
