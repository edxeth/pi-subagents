import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createCallStreakCounter } from "./child-call-streak.ts";
import {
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

declare global {
	var piSubagentsChildStateGenerationV1: number | undefined;
}

type ChildInterrupt = NonNullable<ChildStateSnapshot["interrupt"]>;

const interruptRecorders = new WeakMap<ExtensionAPI, (interrupt: ChildInterrupt) => void>();

export function recordChildInterrupt(pi: ExtensionAPI, interrupt: ChildInterrupt) {
	interruptRecorders.get(pi)?.(interrupt);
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

function rawArgs(args: JsonValue | undefined) {
	return headBytes(JSON.stringify(args ?? {}), RUNNING_ARGS_BYTES);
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

export function installChildStateRecorder(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || env[PI_SUBAGENT_DISABLE_OBSERVATION] === "1") return;
	const path = sessionFile;
	let snapshot = initialSnapshot(Date.now());
	let streaks = createCallStreakCounter();
	const running = new Map<string, ChildRunningTool>();
	let inRun = false;
	let lastWriteAt = Number.NEGATIVE_INFINITY;
	let pendingWrite: ReturnType<typeof setTimeout> | undefined;

	const writeNow = () => {
		clearTimeout(pendingWrite);
		pendingWrite = undefined;
		lastWriteAt = Date.now();
		snapshot.updatedAt = lastWriteAt;
		snapshot.runningTools = [...running.values()];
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
		writeNow();
	});

	pi.on("agent_start", () => {
		inRun = true;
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
		const tool: ChildRunningTool = {
			id: event.toolCallId,
			name: event.toolName,
			args: rawArgs(event.args),
			startedAt: Date.now(),
		};

		if (event.parentToolCallId !== undefined) {
			tool.parentId = event.parentToolCallId;
			snapshot.nestedToolCalls += 1;
		}

		streaks.started(event.toolCallId, event.args, event.parentToolCallId);
		running.set(event.toolCallId, tool);
		snapshot.toolCalls += 1;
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
		writeNow();
	});
}
