import { readFileSync } from "node:fs";
import { SUBAGENT_DONE_TOOL_NAME, SUBAGENT_MESSAGE_TOOL_NAME } from "../tools/tool-names.ts";
import type { SubagentSummarySource } from "../types.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonNumber,
	readJsonString,
} from "./session-json.ts";

export interface SessionUsage {
	totalTokens?: number;
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface SessionContentBlock {
	type?: string;
	id?: string;
	name?: string;
	text?: string;
}

export interface SessionMessageLike {
	role?: string;
	content?: SessionContentBlock[];
	usage?: SessionUsage;
	stopReason?: string;
	errorMessage?: string;
	toolCallId?: string;
	provider?: string;
	model?: string;
}

export interface SessionEntryLike {
	type?: string;
	timestamp?: unknown;
	message?: SessionMessageLike;
}

function getNonEmptyLines(sessionFile: string | number) {
	return readFileSync(sessionFile, "utf8")
		.split("\n")
		.filter((line) => line.trim());
}

function parseEntryLine(sessionFile: string, line: string, lineNumber: number) {
	try {
		return parseJson(line) satisfies JsonValue;
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`Invalid session JSONL at ${sessionFile}:${lineNumber}: ${message}`, { cause: error });
	}
}

export function getEntries(sessionFile: string) {
	return getNonEmptyLines(sessionFile).map((line, index) =>
		parseEntryLine(sessionFile, line, index + 1),
	) satisfies JsonValue[];
}

export function getEntryCount(sessionFile: string) {
	return getNonEmptyLines(sessionFile).length;
}

export function getNewEntries(sessionFile: string, afterLine: number) {
	return readEntriesAfter(sessionFile, afterLine).newEntries satisfies JsonValue[];
}

export function readEntriesAfter(sessionFile: string, afterLine: number, fd?: number) {
	const lines = getNonEmptyLines(fd ?? sessionFile);

	return {
		entryCount: lines.length,
		newEntries: lines.slice(afterLine).map((line, index) => parseEntryLine(sessionFile, line, afterLine + index + 1)),
	};
}

function readMessageOf(entry: JsonValue) {
	if (!isJsonObject(entry) || entry.type !== "message") return undefined;

	return (isJsonObject(entry.message) ? entry.message : undefined) satisfies JsonObject | undefined;
}

function collectTextBlocks(content: JsonValue | undefined) {
	const texts: string[] = [];

	if (!Array.isArray(content)) return texts;

	for (const block of content) {
		if (!isJsonObject(block) || block.type !== "text") continue;
		const text = readJsonString(block.text);

		if (text !== undefined && text.trim() !== "") texts.push(text);
	}

	return texts;
}

function getTextContent(message: JsonObject) {
	const texts = collectTextBlocks(message.content);

	return texts.length > 0 && texts.join("").trim() ? texts.join("\n") : null;
}

function getStopReason(message: JsonObject) {
	const stopReason = readJsonString(message.stopReason);

	return stopReason !== undefined && stopReason.trim() !== "" ? stopReason : null;
}

function isToolUseStopReason(stopReason: string | null) {
	return stopReason?.replace(/[-_]/g, "").toLowerCase() === "tooluse";
}

function getTerminalStopMessage(message: JsonObject) {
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

function getSubagentTerminalStopMessage(stopReason: string) {
	return `Subagent stopped before producing a result (stopReason: ${stopReason})`;
}

export function getSubagentTerminalStopReason(summary: string) {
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

function contextTokensFromUsage(usage: JsonObject) {
	const total = readJsonNumber(usage.totalTokens);

	if (total !== undefined) return total;

	return CONTEXT_USAGE_PARTS.reduce((sum, part) => sum + (readJsonNumber(usage[part]) ?? 0), 0);
}

export function findLatestAssistantContextSnapshot(entries: readonly JsonValue[]) {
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

		return snapshot satisfies AssistantContextSnapshot | undefined;
	}

	return undefined;
}

function withTruncationNotice(message: JsonObject, text: string) {
	if (getStopReason(message) !== "length") return text;

	return `${text}\n\nSub-agent output: the final response was cut off at the model's output token limit, so this report may be incomplete.`;
}

function findLastAssistantOutput(entries: readonly JsonValue[]) {
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = readMessageOf(entries[i]);

		if (message?.role !== "assistant") continue;
		const text = getTextContent(message);

		if (text)
			return {
				summary: withTruncationNotice(message, text),
				summarySource: "subagent",
			} satisfies SubagentOutput | null;

		if (isToolUseStopReason(getStopReason(message))) return null;

		const stopMessage = getTerminalStopMessage(message);

		if (stopMessage) return { summary: stopMessage, summarySource: "runtime" } satisfies SubagentOutput | null;
	}

	return null;
}

export function findLastSubagentOutputWithSource(entries: readonly JsonValue[]) {
	const assistantOutput = findLastAssistantOutput(entries);

	if (assistantOutput) return assistantOutput satisfies SubagentOutput | null;

	for (let i = entries.length - 1; i >= 0; i--) {
		const message = readMessageOf(entries[i]);

		if (message?.role !== "toolResult") continue;

		if (message.toolName === SUBAGENT_DONE_TOOL_NAME) continue;

		if (message.toolName === SUBAGENT_MESSAGE_TOOL_NAME) continue;
		const text = getTextContent(message);

		if (text) return { summary: text, summarySource: "subagent" } satisfies SubagentOutput | null;
	}

	return null;
}

function readSessionContentBlock(block: JsonObject) {
	const decoded: SessionContentBlock = {};
	const type = readJsonString(block.type);
	const id = readJsonString(block.id);
	const name = readJsonString(block.name);
	const text = readJsonString(block.text);

	if (type !== undefined) decoded.type = type;

	if (id !== undefined) decoded.id = id;

	if (name !== undefined) decoded.name = name;

	if (text !== undefined) decoded.text = text;

	return decoded satisfies SessionContentBlock;
}

function readSessionUsage(usage: JsonObject) {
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

	return decoded satisfies SessionUsage;
}

function readSessionRichFields(message: JsonObject) {
	const rich: Pick<SessionMessageLike, "usage" | "content"> = {};

	if (isJsonObject(message.usage)) rich.usage = readSessionUsage(message.usage);

	if (Array.isArray(message.content)) {
		rich.content = message.content.filter(isJsonObject).map(readSessionContentBlock);
	}

	return rich satisfies Pick<SessionMessageLike, "usage" | "content">;
}

function readSessionMessageLike(message: JsonObject) {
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

	return decoded satisfies SessionMessageLike;
}

export function readSessionEntryLike(line: JsonValue) {
	const entry: SessionEntryLike = {};

	if (!isJsonObject(line)) return entry satisfies SessionEntryLike;
	const type = readJsonString(line.type);

	if (type !== undefined) entry.type = type;

	if (isJsonObject(line.message)) entry.message = readSessionMessageLike(line.message);

	return entry satisfies SessionEntryLike;
}
