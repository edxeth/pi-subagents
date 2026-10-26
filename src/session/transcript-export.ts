import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ChildBranchMove } from "./child-state-sidecar.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "./session-json.ts";
import { readActiveBranch } from "./session-steps.ts";

/** Name and version of the export format, written in every export's first line. */
const EXPORT_FORMAT = "pi-subagents-transcript-export";

const EXPORT_VERSION = 1;

/**
 * The most bytes of one tool result an export keeps: the first and the last
 * half, around a marker. Long string arguments of a tool call are cut the same way.
 */
export const TOOL_RESULT_CAP_BYTES = 4096;

/** The child whose transcript is exported, and where its session file is. */
export interface TranscriptExportSource {
	sessionFile: string;
	/** An operator branch move the session file may not show yet (from the child's state file). */
	branchMove?: ChildBranchMove;
	child: { id: string; name: string; agent?: string };
}

export type TranscriptExportResult =
	| { kind: "missing" }
	/** The export would hold `bytes`, over `maxBytes`: nothing was written. */
	| { kind: "too-large"; bytes: number; maxBytes: number }
	| { kind: "ok"; records: number; bytes: number; cappedToolResults: number };

// The record kinds of the export format (skills/pi-subagents-transcript-reading/SKILL.md describes them).

/** A prompt or steer (`user`), or a message of a role this format does not know, by its role. */
interface TextRecord {
	kind: string;
	text: string;
}

interface AssistantRecord {
	kind: "assistant";
	text: string;
	/** `provider/model`. */
	model?: string;
	stop?: string;
	error?: string;
}

interface ToolCallRecord {
	kind: "tool_call";
	call: string;
	tool: string;
	args: JsonValue;
}

interface ToolResultRecord {
	kind: "tool_result";
	call: string;
	tool: string;
	error: boolean;
	/** Size of the full result text. */
	bytes: number;
	text: string;
	capped?: true;
}

/** A shell command the user ran (`!command`). */
interface UserBashRecord {
	kind: "user_bash";
	command: string;
	exitCode?: number;
	text: string;
	capped?: true;
}

/** A message an extension added to the conversation. */
interface ExtensionMessageRecord {
	kind: "message";
	type: string;
	text: string;
}

interface CompactionRecord {
	kind: "compaction";
	summary: string;
	tokensBefore?: number;
}

interface BranchSummaryRecord {
	kind: "branch_summary";
	summary: string;
}

interface ModelChangeRecord {
	kind: "model_change";
	model: string;
}

interface ThinkingLevelRecord {
	kind: "thinking_level_change";
	level: string;
}

interface ContextEditRecord {
	kind: "context_edit";
	target: string;
	edit: "omitted" | "replaced";
}

type ExportRecord =
	| TextRecord
	| AssistantRecord
	| ToolCallRecord
	| ToolResultRecord
	| UserBashRecord
	| ExtensionMessageRecord
	| CompactionRecord
	| BranchSummaryRecord
	| ModelChangeRecord
	| ThinkingLevelRecord
	| ContextEditRecord;

/** What the export left out or cut, counted for its header. */
interface ExportCounts {
	thinkingBlocks: number;
	systemMessages: number;
	otherEntries: number;
	cappedToolResults: number;
}

/** A text as the export keeps it. */
interface KeptText {
	text: string;
	capped: boolean;
}

/** The start of `buffer` up to `bytes`, ending before a split character. */
function headOf(buffer: Buffer, bytes: number): string {
	let end = bytes;

	// A UTF-8 continuation byte (10xxxxxx) at the cut means a character spans it.
	while (end > 0 && (buffer[end] & 0xc0) === 0x80) end--;

	return buffer.subarray(0, end).toString("utf8");
}

/** The end of `buffer`, at most `bytes` long, starting after a split character. */
function tailOf(buffer: Buffer, bytes: number): string {
	let start = buffer.length - bytes;

	while (start < buffer.length && (buffer[start] & 0xc0) === 0x80) start++;

	return buffer.subarray(start).toString("utf8");
}

/** `text` cut to its head and tail around a marker when it is over the cap. */
function capped(text: string): KeptText {
	const buffer = Buffer.from(text, "utf8");

	if (buffer.length <= TOOL_RESULT_CAP_BYTES) return { text, capped: false };
	const head = headOf(buffer, TOOL_RESULT_CAP_BYTES / 2);
	const tail = tailOf(buffer, TOOL_RESULT_CAP_BYTES / 2);
	const cut = buffer.length - Buffer.byteLength(head) - Buffer.byteLength(tail);

	return { text: `${head}\n[… ${cut} bytes cut by the transcript export …]\n${tail}`, capped: true };
}

/** A tool call's arguments with every string over the cap cut. */
function cappedArguments(value: JsonValue | undefined): JsonValue {
	if (value === undefined) return {};
	const text = readJsonString(value);

	if (text !== undefined) return capped(text).text;

	if (Array.isArray(value)) return value.map((item) => cappedArguments(item));

	if (isJsonObject(value)) {
		return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cappedArguments(item)]));
	}

	return value;
}

/** The text of a message content: a plain string, or its text blocks joined by newlines; images become a placeholder. */
function contentText(content: JsonValue | undefined): string {
	const plain = readJsonString(content);

	if (plain !== undefined) return plain;

	if (!Array.isArray(content)) return "";

	return content
		.filter(isJsonObject)
		.flatMap((block) => {
			if (block.type === "text") return [readJsonString(block.text) ?? ""];

			if (block.type === "image") return [`[image ${readJsonString(block.mimeType) ?? "?"}]`];

			return [];
		})
		.join("\n");
}

function assistantRecords(message: JsonObject, counts: ExportCounts): ExportRecord[] {
	const blocks = Array.isArray(message.content) ? message.content.filter(isJsonObject) : [];
	const records: ExportRecord[] = [];
	const text = contentText(blocks);
	const stop = readJsonString(message.stopReason) ?? "";

	// Kept by block type: text and tool calls. Thinking, redacted thinking and any other block type are dropped.
	counts.thinkingBlocks += blocks.filter((block) => block.type !== "text" && block.type !== "toolCall").length;

	if (text.trim() !== "" || (stop !== "stop" && stop !== "toolUse")) {
		const record: AssistantRecord = { kind: "assistant", text };
		const provider = readJsonString(message.provider);
		const model = readJsonString(message.model);
		const error = readJsonString(message.errorMessage);

		if (provider !== undefined && model !== undefined) record.model = `${provider}/${model}`;

		if (stop !== "") record.stop = stop;

		if (error !== undefined) record.error = error;
		records.push(record);
	}

	for (const block of blocks.filter((item) => item.type === "toolCall")) {
		records.push({
			kind: "tool_call",
			call: readJsonString(block.id) ?? "",
			tool: readJsonString(block.name) ?? "",
			args: cappedArguments(block.arguments),
		});
	}

	return records;
}

function toolResultRecord(message: JsonObject, counts: ExportCounts): ToolResultRecord {
	const full = contentText(message.content);
	const kept = capped(full);

	const record: ToolResultRecord = {
		kind: "tool_result",
		call: readJsonString(message.toolCallId) ?? "",
		tool: readJsonString(message.toolName) ?? "",
		error: readJsonBoolean(message.isError) === true,
		bytes: Buffer.byteLength(full),
		text: kept.text,
	};

	if (kept.capped) {
		record.capped = true;
		counts.cappedToolResults += 1;
	}

	return record;
}

function userBashRecord(message: JsonObject): UserBashRecord {
	const output = capped(readJsonString(message.output) ?? "");
	const record: UserBashRecord = { kind: "user_bash", command: readJsonString(message.command) ?? "", text: "" };
	const exitCode = readJsonNumber(message.exitCode);

	if (exitCode !== undefined) record.exitCode = exitCode;
	record.text = output.text;

	if (output.capped) record.capped = true;

	return record;
}

function messageRecords(entry: JsonObject, counts: ExportCounts): ExportRecord[] {
	const message = isJsonObject(entry.message) ? entry.message : {};
	const role = readJsonString(message.role) ?? "message";

	switch (role) {
		case "system":
			// The prompt sections and tool declarations.
			counts.systemMessages += 1;

			return [];
		case "assistant":
			return assistantRecords(message, counts);
		case "toolResult":
			return [toolResultRecord(message, counts)];
		case "bashExecution":
			return [userBashRecord(message)];
		default:
			return [{ kind: role, text: readJsonString(message.summary) ?? contentText(message.content) }];
	}
}

function compactionRecord(entry: JsonObject, counts: ExportCounts): CompactionRecord {
	// The checkpoint of the system prompt and tools is system material.
	if (entry.systemMessage !== undefined) counts.systemMessages += 1;
	const record: CompactionRecord = { kind: "compaction", summary: readJsonString(entry.summary) ?? "" };
	const tokens = readJsonNumber(entry.tokensBefore);

	if (tokens !== undefined) record.tokensBefore = tokens;

	return record;
}

/** The records one branch entry adds; entries outside the model's context (extension state, labels, usage) add none. */
function entryRecords(entry: JsonObject, counts: ExportCounts): ExportRecord[] {
	switch (entry.type) {
		case "message":
			return messageRecords(entry, counts);
		case "custom_message":
			return [{ kind: "message", type: readJsonString(entry.customType) ?? "", text: contentText(entry.content) }];
		case "compaction":
			return [compactionRecord(entry, counts)];
		case "branch_summary":
			return [{ kind: "branch_summary", summary: readJsonString(entry.summary) ?? "" }];
		case "model_change":
			return [
				{
					kind: "model_change",
					model: `${readJsonString(entry.provider) ?? "?"}/${readJsonString(entry.modelId) ?? "?"}`,
				},
			];
		case "thinking_level_change":
			return [{ kind: "thinking_level_change", level: readJsonString(entry.thinkingLevel) ?? "" }];
		case "context_edit":
			return [
				{
					kind: "context_edit",
					target: readJsonString(entry.targetId) ?? "",
					edit: entry.replacement === null ? "omitted" : "replaced",
				},
			];
		default:
			counts.otherEntries += 1;

			return [];
	}
}

/**
 * Write a filtered export of a child's session to `path` as JSON lines: one
 * header line, then one record per step along the active branch, oldest first.
 * Thinking blocks are dropped by block type; system messages and the system
 * checkpoint of a compaction are left out; each tool result over
 * `TOOL_RESULT_CAP_BYTES` keeps its head and tail around a marker. Secrets in
 * tool arguments and results are not scrubbed. The file is private to the user
 * (mode 0600, folder 0700) and replaced atomically. User and assistant text is
 * not cut, so an export over `maxBytes` is refused before anything is written.
 */
export function writeTranscriptExport(
	source: TranscriptExportSource,
	path: string,
	now: number,
	maxBytes: number,
): TranscriptExportResult {
	const read = readActiveBranch(source.sessionFile, source.branchMove);

	if (read.kind === "missing") return read;
	const counts: ExportCounts = { thinkingBlocks: 0, systemMessages: 0, otherEntries: 0, cappedToolResults: 0 };
	const lines: string[] = [];

	for (const entry of read.branch) {
		const at = readJsonString(entry.timestamp) ?? "";
		const id = readJsonString(entry.id) ?? "";

		// Each line starts with the kind, then where the step sits in the session.
		for (const record of entryRecords(entry, counts)) {
			lines.push(JSON.stringify(Object.assign({ kind: record.kind, at, entry: id }, record)));
		}
	}

	const header = {
		kind: "export",
		format: EXPORT_FORMAT,
		version: EXPORT_VERSION,
		child: source.child,
		sessionFile: source.sessionFile,
		cwd: readJsonString(read.header?.cwd) ?? "",
		exportedAt: new Date(now).toISOString(),
		records: lines.length,
		toolResultCapBytes: TOOL_RESULT_CAP_BYTES,
		cappedToolResults: counts.cappedToolResults,
		dropped: {
			thinkingBlocks: counts.thinkingBlocks,
			systemMessages: counts.systemMessages,
			offBranchEntries: read.offBranch,
			otherEntries: counts.otherEntries,
		},
		notes: read.notes,
	};

	const text = `${[JSON.stringify(header), ...lines].join("\n")}\n`;
	const bytes = Buffer.byteLength(text);

	if (bytes > maxBytes) return { kind: "too-large", bytes, maxBytes };
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.tmp-${process.pid}`;
	writeFileSync(temporary, text, { mode: 0o600 });
	renameSync(temporary, path);

	return {
		kind: "ok",
		records: lines.length,
		bytes,
		cappedToolResults: counts.cappedToolResults,
	};
}
