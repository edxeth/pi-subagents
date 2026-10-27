import { randomBytes } from "node:crypto";
import { appendFileSync, copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { SUBAGENT_DONE_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";
import type {
	SessionContentBlock,
	SessionEntryLike,
	SessionMessageLike,
	SessionUsage,
	SubagentSummarySource,
} from "../types.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonNumber,
	readJsonString,
} from "./session-json.ts";

function getNonEmptyLines(sessionFile: string): string[] {
	return readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter((line) => line.trim());
}

function parseEntryLine(sessionFile: string, line: string, lineNumber: number): JsonValue {
	try {
		return parseJson(line);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid session JSONL at ${sessionFile}:${lineNumber}: ${message}`, { cause: error });
	}
}

/**
 * Every non-empty JSONL line of a session file, in file order.
 *
 * This is the syntax-strict wire reader: a malformed line throws, and nothing
 * else is filtered. Header, partial, historical and unknown records all come
 * back untouched, so line counts stay aligned with `getEntryCount` and
 * `mergeNewEntries` copies records without losing fields. A line is only known
 * to be JSON; narrow it with the `session-json.ts` readers before trusting a
 * field. It is deliberately not the SDK's `FileEntry`, which no parse here
 * establishes.
 */
export function getEntries(sessionFile: string): JsonValue[] {
	return getNonEmptyLines(sessionFile).map((line, index) => parseEntryLine(sessionFile, line, index + 1));
}

export function getLeafId(sessionFile: string): string | null {
	const entries = getEntries(sessionFile);

	return readLeafEntryId(entries[entries.length - 1]);
}

/** The id of the leaf entry; a non-object last line has none. */
function readLeafEntryId(last: JsonValue | undefined): string | null {
	if (!isJsonObject(last)) return null;

	return readJsonString(last.id) ?? null;
}

export function getEntryCount(sessionFile: string): number {
	return getNonEmptyLines(sessionFile).length;
}

export function getNewEntries(sessionFile: string, afterLine: number): JsonValue[] {
	return readEntriesAfter(sessionFile, afterLine).newEntries;
}

/**
 * The entry count and the entries after `afterLine`, taken from one read of the
 * file. A caller that keeps the count as a cursor needs both from the same
 * snapshot: with two reads, a record appended between them is either counted
 * without being examined or examined twice.
 */
export function readEntriesAfter(sessionFile: string, afterLine: number) {
	const lines = getNonEmptyLines(sessionFile);

	return {
		entryCount: lines.length,
		newEntries: lines.slice(afterLine).map((line, index) => parseEntryLine(sessionFile, line, afterLine + index + 1)),
	};
}

/** The `message` object of a `type: "message"` entry. Other records, and message entries without an object message, have none. */
function readMessageOf(entry: JsonValue): JsonObject | undefined {
	if (!isJsonObject(entry) || entry.type !== "message") return undefined;

	return isJsonObject(entry.message) ? entry.message : undefined;
}

/** Non-blank text of every `text` block, in content order; non-object elements carry no text. */
function collectTextBlocks(content: JsonValue | undefined): string[] {
	const texts: string[] = [];

	if (!Array.isArray(content)) return texts;

	for (const block of content) {
		if (!isJsonObject(block) || block.type !== "text") continue;
		const text = readJsonString(block.text);

		if (text !== undefined && text.trim() !== "") texts.push(text);
	}

	return texts;
}

function getTextContent(message: JsonObject): string | null {
	const texts = collectTextBlocks(message.content);

	return texts.length > 0 && texts.join("").trim() ? texts.join("\n") : null;
}

function getStopReason(message: JsonObject): string | null {
	const stopReason = readJsonString(message.stopReason);

	return stopReason !== undefined && stopReason.trim() !== "" ? stopReason : null;
}

function isToolUseStopReason(stopReason: string | null): boolean {
	return stopReason?.replace(/[-_]/g, "").toLowerCase() === "tooluse";
}

function getTerminalStopMessage(message: JsonObject): string | null {
	const stopReason = getStopReason(message);

	if (!stopReason) return null;

	const errorMessage = readJsonString(message.errorMessage);

	if (stopReason === "error") {
		return errorMessage !== undefined && errorMessage.trim() !== ""
			? `Subagent error: ${errorMessage.trim()}`
			: "Subagent error";
	}

	return getSubagentTerminalStopMessage(stopReason);
}

function getSubagentTerminalStopMessage(stopReason: string): string {
	return `Subagent stopped before producing a result (stopReason: ${stopReason})`;
}

export function getSubagentTerminalStopReason(summary: string): string | null {
	const match = /^Subagent stopped before producing a result \(stopReason: (.+)\)$/.exec(summary);

	return match?.[1]?.trim() || null;
}

export interface SubagentOutput {
	summary: string;
	summarySource: SubagentSummarySource;
}

export interface AssistantContextSnapshot {
	contextTokens: number;
	provider?: string;
	model?: string;
}

const CONTEXT_USAGE_PARTS = ["input", "output", "cacheRead", "cacheWrite"] as const;

/** Context tokens a usage record reports: its total, or the sum of its parts. */
function contextTokensFromUsage(usage: JsonObject): number {
	const total = readJsonNumber(usage.totalTokens);

	if (total !== undefined) return total;

	return CONTEXT_USAGE_PARTS.reduce((sum, part) => sum + (readJsonNumber(usage[part]) ?? 0), 0);
}

export function findLatestAssistantContextSnapshot(
	entries: readonly JsonValue[],
): AssistantContextSnapshot | undefined {
	for (let index = entries.length - 1; index >= 0; index--) {
		const message = readMessageOf(entries[index]);

		if (message?.role !== "assistant") continue;

		const usage = message.usage;

		if (!isJsonObject(usage)) continue;

		const snapshot: AssistantContextSnapshot = { contextTokens: contextTokensFromUsage(usage) };
		const provider = readJsonString(message.provider);
		const model = readJsonString(message.model);

		if (provider !== undefined) snapshot.provider = provider;

		if (model !== undefined) snapshot.model = model;

		return snapshot;
	}

	return undefined;
}

export function findLatestAssistantContextTokens(entries: readonly JsonValue[]): number | undefined {
	return findLatestAssistantContextSnapshot(entries)?.contextTokens;
}

/** A final response's text, with a notice appended when the model cut it off at its output token limit. */
function withTruncationNotice(message: JsonObject, text: string): string {
	if (getStopReason(message) !== "length") return text;

	return `${text}\n\nSub-agent output: the final response was cut off at the model's output token limit, so this report may be incomplete.`;
}

function findLastAssistantOutput(entries: readonly JsonValue[]): SubagentOutput | null {
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = readMessageOf(entries[i]);

		if (message?.role !== "assistant") continue;
		const text = getTextContent(message);

		if (text) return { summary: withTruncationNotice(message, text), summarySource: "subagent" };

		// A tool-use assistant message is a boundary, not a final answer. Stop
		// before stale assistant text and let the caller inspect the trailing tool
		// result, which may be the intentional output of a terminating tool.
		if (isToolUseStopReason(getStopReason(message))) return null;

		// A terminal assistant turn with no text is still the child outcome.
		// Mark the synthesized status as runtime-owned instead of presenting it as
		// the child's work.
		const stopMessage = getTerminalStopMessage(message);

		if (stopMessage) return { summary: stopMessage, summarySource: "runtime" };
	}

	return null;
}

export function findLastAssistantMessage(entries: readonly JsonValue[]): string | null {
	return findLastAssistantOutput(entries)?.summary ?? null;
}

export function findLastSubagentOutputWithSource(entries: readonly JsonValue[]): SubagentOutput | null {
	const assistantOutput = findLastAssistantOutput(entries);

	if (assistantOutput) return assistantOutput;

	for (let i = entries.length - 1; i >= 0; i--) {
		const message = readMessageOf(entries[i]);

		if (message?.role !== "toolResult") continue;

		if (message.toolName === SUBAGENT_DONE_TOOL_NAME) continue;

		// A message receipt (or the ask-and-end result of a question) is not the child's output.
		if (message.toolName === SUBAGENT_MESSAGE_TOOL_NAME) continue;
		const text = getTextContent(message);

		if (text) return { summary: text, summarySource: "subagent" };
	}

	return null;
}

export function findLastSubagentOutput(entries: readonly JsonValue[]): string | null {
	return findLastSubagentOutputWithSource(entries)?.summary ?? null;
}

export function appendBranchSummary(
	sessionFile: string,
	branchPointId: string,
	fromId: string | null,
	summary: string,
): string {
	const id = randomBytes(4).toString("hex");

	const entry = {
		type: "branch_summary",
		id,
		parentId: branchPointId,
		timestamp: new Date().toISOString(),
		fromId: fromId ?? branchPointId,
		summary,
	};

	appendFileSync(sessionFile, `${JSON.stringify(entry)}\n`, "utf8");

	return id;
}

export function copySessionFile(sessionFile: string, destDir: string): string {
	const id = randomBytes(4).toString("hex");
	const dest = join(destDir, `subagent-${id}.jsonl`);
	copyFileSync(sessionFile, dest);

	return dest;
}

export function mergeNewEntries(sourceFile: string, targetFile: string, afterLine: number): JsonValue[] {
	const entries = getNewEntries(sourceFile, afterLine);

	for (const entry of entries) {
		appendFileSync(targetFile, `${JSON.stringify(entry)}\n`, "utf8");
	}

	return entries;
}

function readSessionContentBlock(block: JsonObject): SessionContentBlock {
	const decoded: SessionContentBlock = {};
	const type = readJsonString(block.type);
	const id = readJsonString(block.id);
	const name = readJsonString(block.name);
	const text = readJsonString(block.text);

	if (type !== undefined) decoded.type = type;

	if (id !== undefined) decoded.id = id;

	if (name !== undefined) decoded.name = name;

	if (text !== undefined) decoded.text = text;

	return decoded;
}

function readSessionUsage(usage: JsonObject): SessionUsage {
	const decoded: SessionUsage = {};
	const totalTokens = readJsonNumber(usage.totalTokens);
	const input = readJsonNumber(usage.input);
	const output = readJsonNumber(usage.output);
	const cacheRead = readJsonNumber(usage.cacheRead);
	const cacheWrite = readJsonNumber(usage.cacheWrite);

	if (totalTokens !== undefined) decoded.totalTokens = totalTokens;

	if (input !== undefined) decoded.input = input;

	if (output !== undefined) decoded.output = output;

	if (cacheRead !== undefined) decoded.cacheRead = cacheRead;

	if (cacheWrite !== undefined) decoded.cacheWrite = cacheWrite;

	return decoded;
}

/** The usage and content blocks of a wire message, decoded field-by-field; absent shapes stay absent. */
function readSessionRichFields(message: JsonObject): Pick<SessionMessageLike, "usage" | "content"> {
	const rich: Pick<SessionMessageLike, "usage" | "content"> = {};

	if (isJsonObject(message.usage)) rich.usage = readSessionUsage(message.usage);

	if (Array.isArray(message.content)) {
		rich.content = message.content.filter(isJsonObject).map(readSessionContentBlock);
	}

	return rich;
}

function readSessionMessageLike(message: JsonObject): SessionMessageLike {
	const decoded: SessionMessageLike = {};
	const role = readJsonString(message.role);
	const stopReason = readJsonString(message.stopReason);
	const errorMessage = readJsonString(message.errorMessage);
	const toolCallId = readJsonString(message.toolCallId);
	const provider = readJsonString(message.provider);
	const model = readJsonString(message.model);

	if (role !== undefined) decoded.role = role;

	if (stopReason !== undefined) decoded.stopReason = stopReason;

	if (errorMessage !== undefined) decoded.errorMessage = errorMessage;

	if (toolCallId !== undefined) decoded.toolCallId = toolCallId;

	if (provider !== undefined) decoded.provider = provider;

	if (model !== undefined) decoded.model = model;

	Object.assign(decoded, readSessionRichFields(message));

	return decoded;
}

/**
 * The consumer-facing view of one raw session line: its `type` and, for an
 * object `message`, the fields runtime readers use. Each field is decoded on
 * its own, so a malformed field is dropped instead of discarding the entry. A
 * line that is not an object yields an empty entry, which keeps positions
 * aligned with the raw lines.
 */
export function readSessionEntryLike(line: JsonValue): SessionEntryLike {
	const entry: SessionEntryLike = {};

	if (!isJsonObject(line)) return entry;
	const type = readJsonString(line.type);

	if (type !== undefined) entry.type = type;

	if (isJsonObject(line.message)) entry.message = readSessionMessageLike(line.message);

	return entry;
}
