import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ChildBranchMove } from "../child-state/child-state-sidecar.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "../session/session-json.ts";
import { utf8Head, utf8Tail } from "../text/cut-text.ts";
import { activeBranch, branchLine } from "../session/active-branch.ts";

const EXPORT_FORMAT = "pi-subagents-transcript-export";

const EXPORT_VERSION = 1;

export const TOOL_RESULT_CAP_BYTES = 4096;

export interface TranscriptExportSource {
	sessionFile: string;
	branchMove?: ChildBranchMove;
	child: { id: string; name: string; agent?: string };
}

type TranscriptExportResult =
	| { kind: "missing" }
	| { kind: "too-large"; bytes: number; maxBytes: number }
	| { kind: "ok"; records: number; bytes: number; cappedToolResults: number };

interface TextRecord {
	kind: string;
	text: string;
}

interface AssistantRecord {
	kind: "assistant";
	text: string;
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
	bytes: number;
	text: string;
	capped?: true;
}

interface UserBashRecord {
	kind: "user_bash";
	command: string;
	exitCode?: number;
	text: string;
	capped?: true;
}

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

interface ParsedLines {
	entries: JsonObject[];
	malformed: number;
	truncatedLast: boolean;
}

function parseLines(text: string) {
	const lines = text.split("\n");
	const parsed: ParsedLines = { entries: [], malformed: 0, truncatedLast: false };

	for (const [index, line] of lines.entries()) {
		if (line.trim() === "") continue;
		let value: JsonValue;

		try {
			value = parseJson(line);
		} catch {
			if (index === lines.length - 1) parsed.truncatedLast = true;
			else parsed.malformed += 1;
			continue;
		}

		if (isJsonObject(value)) parsed.entries.push(value);
		else parsed.malformed += 1;
	}

	return parsed satisfies ParsedLines;
}

type ActiveBranchRead =
	| { kind: "missing" }
	| {
			kind: "ok";
			header?: JsonObject;
			branch: JsonObject[];
			offBranch: number;
			notes: string[];
	  };

function readActiveBranch(sessionFile: string, branchMove: ChildBranchMove | undefined) {
	let text: string;

	try {
		text = readFileSync(sessionFile, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { kind: "missing" } satisfies ActiveBranchRead;

		throw error;
	}

	const { entries, malformed, truncatedLast } = parseLines(text);
	const lines = entries.map(branchLine);
	const branch = [...activeBranch(lines, branchMove)].toReversed().map((line) => entries[line]);
	const withId = entries.filter((entry, line) => entry.type !== "session" && lines[line].id !== undefined).length;
	const notes: string[] = [];

	if (truncatedLast) notes.push("the last line is still being written; it was skipped");

	if (malformed > 0) notes.push(`${malformed} malformed lines skipped`);

	return {
		kind: "ok",
		header: entries.find((entry) => entry.type === "session"),
		branch,
		offBranch: withId - branch.length,
		notes,
	} satisfies ActiveBranchRead;
}

interface ExportCounts {
	thinkingBlocks: number;
	systemMessages: number;
	otherEntries: number;
	cappedToolResults: number;
}

interface KeptText {
	text: string;
	capped: boolean;
}

function capped(text: string) {
	const buffer = Buffer.from(text, "utf8");

	if (buffer.length <= TOOL_RESULT_CAP_BYTES) return { text, capped: false } satisfies KeptText;
	const head = utf8Head(buffer, TOOL_RESULT_CAP_BYTES / 2);
	const tail = utf8Tail(buffer, TOOL_RESULT_CAP_BYTES / 2);
	const cut = buffer.length - Buffer.byteLength(head) - Buffer.byteLength(tail);

	return { text: `${head}\n[… ${cut} bytes cut by the transcript export …]\n${tail}`, capped: true } satisfies KeptText;
}

function cappedArguments(value: JsonValue | undefined) {
	if (value === undefined) return {} satisfies JsonValue;
	const text = readJsonString(value);

	if (text !== undefined) return capped(text).text satisfies JsonValue;

	if (Array.isArray(value)) {
		const items: JsonValue[] = value.map((item) => cappedArguments(item));

		return items;
	}

	if (isJsonObject(value)) {
		const fields: JsonObject = Object.fromEntries(
			Object.entries(value).map(([key, item]) => [key, cappedArguments(item)]),
		);

		return fields;
	}

	return value satisfies JsonValue;
}

function contentText(content: JsonValue | undefined) {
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

function assistantRecords(message: JsonObject, counts: ExportCounts) {
	const blocks = Array.isArray(message.content) ? message.content.filter(isJsonObject) : [];
	const records: ExportRecord[] = [];
	const text = contentText(blocks);
	const stop = readJsonString(message.stopReason) ?? "";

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

	return records satisfies ExportRecord[];
}

function toolResultRecord(message: JsonObject, counts: ExportCounts) {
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

	return record satisfies ToolResultRecord;
}

function userBashRecord(message: JsonObject) {
	const output = capped(readJsonString(message.output) ?? "");
	const record: UserBashRecord = { kind: "user_bash", command: readJsonString(message.command) ?? "", text: "" };
	const exitCode = readJsonNumber(message.exitCode);

	if (exitCode !== undefined) record.exitCode = exitCode;
	record.text = output.text;

	if (output.capped) record.capped = true;

	return record satisfies UserBashRecord;
}

function messageRecords(entry: JsonObject, counts: ExportCounts) {
	const message = isJsonObject(entry.message) ? entry.message : {};
	const role = readJsonString(message.role) ?? "message";

	switch (role) {
		case "system":
			counts.systemMessages += 1;

			return [] satisfies ExportRecord[];
		case "assistant":
			return assistantRecords(message, counts) satisfies ExportRecord[];
		case "toolResult":
			return [toolResultRecord(message, counts)] satisfies ExportRecord[];
		case "bashExecution":
			return [userBashRecord(message)] satisfies ExportRecord[];
		default:
			return [
				{ kind: role, text: readJsonString(message.summary) ?? contentText(message.content) },
			] satisfies ExportRecord[];
	}
}

function compactionRecord(entry: JsonObject, counts: ExportCounts) {
	if (entry.systemMessage !== undefined) counts.systemMessages += 1;
	const record: CompactionRecord = { kind: "compaction", summary: readJsonString(entry.summary) ?? "" };
	const tokens = readJsonNumber(entry.tokensBefore);

	if (tokens !== undefined) record.tokensBefore = tokens;

	return record satisfies CompactionRecord;
}

function entryRecords(entry: JsonObject, counts: ExportCounts) {
	switch (entry.type) {
		case "message":
			return messageRecords(entry, counts) satisfies ExportRecord[];
		case "custom_message":
			return [
				{ kind: "message", type: readJsonString(entry.customType) ?? "", text: contentText(entry.content) },
			] satisfies ExportRecord[];
		case "compaction":
			return [compactionRecord(entry, counts)] satisfies ExportRecord[];
		case "branch_summary":
			return [{ kind: "branch_summary", summary: readJsonString(entry.summary) ?? "" }] satisfies ExportRecord[];
		case "model_change":
			return [
				{
					kind: "model_change",
					model: `${readJsonString(entry.provider) ?? "?"}/${readJsonString(entry.modelId) ?? "?"}`,
				},
			] satisfies ExportRecord[];
		case "thinking_level_change":
			return [
				{ kind: "thinking_level_change", level: readJsonString(entry.thinkingLevel) ?? "" },
			] satisfies ExportRecord[];
		case "context_edit":
			return [
				{
					kind: "context_edit",
					target: readJsonString(entry.targetId) ?? "",
					edit: entry.replacement === null ? "omitted" : "replaced",
				},
			] satisfies ExportRecord[];
		default:
			counts.otherEntries += 1;

			return [] satisfies ExportRecord[];
	}
}

export function writeTranscriptExport(
	source: TranscriptExportSource,
	path: string,
	now: number,
	maxBytes: number,
	files: { writeFileSync: typeof writeFileSync; renameSync: typeof renameSync } = { writeFileSync, renameSync },
) {
	const read = readActiveBranch(source.sessionFile, source.branchMove);

	if (read.kind === "missing") return read satisfies TranscriptExportResult;
	const counts: ExportCounts = { thinkingBlocks: 0, systemMessages: 0, otherEntries: 0, cappedToolResults: 0 };
	const lines: string[] = [];

	for (const entry of read.branch) {
		const at = readJsonString(entry.timestamp) ?? "";
		const id = readJsonString(entry.id) ?? "";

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

	if (bytes > maxBytes) return { kind: "too-large", bytes, maxBytes } satisfies TranscriptExportResult;
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temporary = `${path}.tmp-${process.pid}`;
	files.writeFileSync(temporary, text, { mode: 0o600 });
	files.renameSync(temporary, path);

	return {
		kind: "ok",
		records: lines.length,
		bytes,
		cappedToolResults: counts.cappedToolResults,
	} satisfies TranscriptExportResult;
}
