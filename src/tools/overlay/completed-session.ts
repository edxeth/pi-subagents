import { formatElapsed } from "../../runtime/elapsed-format.ts";
import { getEntries, readSessionEntryLike } from "../../session/session.ts";
import { getSubagentActivityStartIndex } from "../../session/session-files.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonNumber,
	readJsonString,
} from "../../session/session-json.ts";
import type { SessionContentBlock, SessionEntryLike, SessionMessageLike, SessionUsage } from "../../types.ts";
import { compactCount, firstLine } from "./render-helpers.ts";
import type { DetailSection } from "./render-types.ts";

export interface CompletedSessionStats {
	messages: number;
	toolUses: number;
	contextTokens: number;
	inputTokens: number;
	outputTokens: number;
	model?: string;
	provider?: string;
}

function sumUsageParts(usage: SessionUsage) {
	return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].reduce<number>(
		(sum, part) => sum + (part ?? 0),
		0,
	);
}

function usageTotal(usage: SessionUsage) {
	return usage.totalTokens ?? sumUsageParts(usage);
}

function getSessionMessage(entry: SessionEntryLike) {
	return entry.type === "message" ? entry.message : undefined;
}

function collectUsageStats(message: SessionMessageLike, acc: CompletedSessionStats) {
	if (!message.usage) return;

	acc.contextTokens = usageTotal(message.usage);
	acc.inputTokens += message.usage.input ?? 0;
	acc.outputTokens += message.usage.output ?? 0;
}

function collectAssistantMessageStats(message: SessionMessageLike, acc: CompletedSessionStats) {
	if (message.model) acc.model = message.model;

	if (message.provider) acc.provider = message.provider;

	collectUsageStats(message, acc);

	if (Array.isArray(message.content)) {
		acc.toolUses += message.content.filter(
			(block: SessionContentBlock) => block.type === "toolCall" || block.type === "toolUse",
		).length;
	}
}

export function readCompletedSessionStats(sessionFile?: string) {
	if (!sessionFile) return undefined;

	try {
		const acc: CompletedSessionStats = { messages: 0, toolUses: 0, contextTokens: 0, inputTokens: 0, outputTokens: 0 };

		const entries = getEntries(sessionFile);

		const startIndex = getSubagentActivityStartIndex(entries);

		for (let i = startIndex; i < entries.length; i++) {
			const message = getSessionMessage(readSessionEntryLike(entries[i]));

			if (!message) continue;

			if (message.role === "toolResult") {
				acc.toolUses++;
				continue;
			}

			acc.messages++;

			if (message.role !== "assistant") continue;

			collectAssistantMessageStats(message, acc);
		}

		return acc;
	} catch {
		return undefined;
	}
}

export function compactStats(stats?: CompletedSessionStats, fallbackOutputTokens?: number) {
	if (!stats) return fallbackOutputTokens ? [`${compactCount(fallbackOutputTokens)} output`] : [];
	const result: string[] = [];

	if (stats.messages > 0) result.push(`${stats.messages} msg`);

	if (stats.toolUses > 0) result.push(`${stats.toolUses} tool${stats.toolUses === 1 ? "" : "s"}`);

	if (stats.contextTokens > 0) result.push(`${compactCount(stats.contextTokens)} ctx`);
	else if (fallbackOutputTokens) result.push(`${compactCount(fallbackOutputTokens)} output`);

	return result;
}

export interface CompletedRuntimeArgs {
	status: "completed" | "cancelled" | "failed";
	elapsed?: number;
	exitCode?: number;
	outputTokens?: number;
	sessionFile?: string;
	stats?: CompletedSessionStats;
}

function completedOutputTokensValue(args: CompletedRuntimeArgs) {
	if (args.stats?.outputTokens) return compactCount(args.stats.outputTokens);

	return args.outputTokens ? compactCount(args.outputTokens) : undefined;
}

const COMPLETED_RUNTIME_SOURCES: Array<{ label: string; value: (args: CompletedRuntimeArgs) => string | undefined }> = [
	{ label: "status", value: (args) => args.status },
	{ label: "elapsed", value: (args) => (args.elapsed != null ? formatElapsed(args.elapsed) : undefined) },
	{ label: "exit", value: (args) => (args.exitCode != null ? `${args.exitCode}` : undefined) },
	{ label: "messages", value: (args) => (args.stats?.messages ? `${args.stats.messages}` : undefined) },
	{ label: "tool calls", value: (args) => (args.stats?.toolUses ? `${args.stats.toolUses}` : undefined) },
	{
		label: "context tokens",
		value: (args) => (args.stats?.contextTokens ? compactCount(args.stats.contextTokens) : undefined),
	},
	{
		label: "input tokens",
		value: (args) => (args.stats?.inputTokens ? compactCount(args.stats.inputTokens) : undefined),
	},
	{ label: "output tokens", value: completedOutputTokensValue },
	{ label: "session", value: (args) => args.sessionFile || undefined },
];

export function completedRuntimeSection(args: CompletedRuntimeArgs) {
	const fields: Array<{ label: string; value: string }> = [];

	for (const source of COMPLETED_RUNTIME_SOURCES) {
		const value = source.value(args);

		if (value !== undefined) fields.push({ label: source.label, value });
	}

	return { title: "Execution", fields } satisfies DetailSection;
}

export interface RecoveredResultDetails {
	id: string;
	name: string;
	agent?: string;
	status: "completed" | "cancelled" | "failed";
	exitCode?: number;
	elapsed?: number;
	sessionFile?: string;
	errorMessage?: string;
}

function getEntryDetails(entry: JsonObject) {
	if (isJsonObject(entry.details)) return entry.details;

	return isJsonObject(entry.message) && isJsonObject(entry.message.details) ? entry.message.details : undefined;
}

function normalizeRecoveredStatus(rawStatus: string | undefined, exitCode: JsonValue | undefined) {
	return rawStatus === "completed" || rawStatus === "cancelled" || rawStatus === "failed"
		? rawStatus
		: exitCode === 0
			? "completed"
			: "failed";
}

export function recoverResultDetails(entry: JsonObject) {
	if (entry.type !== "custom_message" || entry.customType !== "subagent_result") return undefined;
	const details = getEntryDetails(entry);

	if (!details) return undefined;
	const name = readJsonString(details.name);
	const id = readJsonString(details.id) ?? name;
	const status = normalizeRecoveredStatus(readJsonString(details.status), details.exitCode);

	if (!id || !name) return undefined;

	return {
		id,
		name,
		agent: readJsonString(details.agent),
		status,
		exitCode: readJsonNumber(details.exitCode),
		elapsed: readJsonNumber(details.elapsed),
		sessionFile: readJsonString(details.sessionFile),
		errorMessage: readJsonString(details.errorMessage),
	} satisfies RecoveredResultDetails;
}

export function recoverSummary(entry: JsonObject) {
	const content = readJsonString(entry.content) ?? "";
	const [, afterHeader = content] = content.split(/\n\n/, 2);

	return firstLine(afterHeader.replace(/\n\nSession:[\s\S]*$/, ""), 90) || "completed";
}
