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

/** Minimum gap between two writes; a codemode script can start many calls in a second. */
const STATE_WRITE_INTERVAL_MS = 500;

/** Finished calls the file keeps, newest last. */
const RECENT_TOOL_CALLS = 3;

/** Reply lines the file keeps, from the end of the latest reply. */
const OUTPUT_LINES = 5;

/** Cap for argument, error and output-line previews, in characters. */
const PREVIEW_CHARS = 200;

declare global {
	/** Session starts in this process, kept across `/reload` so each generation gets a new number. */
	var piSubagentsChildStateGenerationV1: number | undefined;
}

/** One line, whitespace collapsed, capped at `PREVIEW_CHARS`. */
function preview(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();

	return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
}

/** Tool arguments as compact JSON, capped. Arguments come from model JSON, so they always serialize. */
function previewArgs(args: JsonValue | undefined): string {
	return preview(JSON.stringify(args ?? {}));
}

/** The text blocks of a tool result as `execute` returned it; images are left out. */
function resultText(result: JsonValue | undefined): string {
	if (!isJsonObject(result) || !Array.isArray(result.content)) return "";

	return result.content
		.filter(isJsonObject)
		.filter((block) => block.type === "text")
		.map((block) => readJsonString(block.text) ?? "")
		.join(" ");
}

function nextGeneration(): string {
	globalThis.piSubagentsChildStateGenerationV1 = (globalThis.piSubagentsChildStateGenerationV1 ?? 0) + 1;

	return `${process.pid}.${globalThis.piSubagentsChildStateGenerationV1}`;
}

function initialSnapshot(now: number): ChildStateSnapshot {
	return {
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
}

/**
 * Record where this child's run is in `<session file>.state`, for the parent's
 * `subagent_status`. The session file cannot show it: queued sequential calls,
 * a long streaming reply, calls nested inside a codemode script and an
 * operator's branch move write no transcript entry while they happen, and a
 * `no-session` child writes no transcript at all.
 *
 * The file changes only on lifecycle and tool events (no heartbeat). Writes are
 * throttled; the last change inside an interval is written by an unref'd timer,
 * so it never keeps a `pi -p` child alive, and `session_shutdown` clears that
 * timer and writes the final state at once.
 */
export function installChildStateRecorder(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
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

	// A throw from a timer would crash the child. A state file that cannot be
	// written stops the recorder instead: the parent then reads the last file
	// that was written, with its age, or no file at all.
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

	/**
	 * Optionally enter a new state, and schedule a write. `activity` false: the
	 * event is not the child's own action (a run start, which a message from
	 * the runtime can cause), so the last activity stays.
	 */
	const touch = (state?: ChildRunState, activity = true) => {
		const now = Date.now();

		if (activity) snapshot.lastActivityAt = now;

		if (state && state !== snapshot.state) {
			snapshot.state = state;
			snapshot.since = now;
		}

		scheduleWrite();
	};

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
		// Pi keeps an operator's branch selection across `/reload`. Until the next
		// entry, the session file still ends with the abandoned branch, so a leaf
		// that is not the last entry is a branch move still in effect.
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

		// Thinking blocks are left out by type: they never reach the file.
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
			args: previewArgs(event.args),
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

	pi.on("tool_execution_end", (event) => {
		const now = Date.now();
		const started = running.get(event.toolCallId);
		running.delete(event.toolCallId);

		const call = {
			name: event.toolName,
			args: started?.args ?? "",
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
		// An aborted run can end without an end event for every started call.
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
