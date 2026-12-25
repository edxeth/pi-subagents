import type { CustomMessageEntry } from "@earendil-works/pi-coding-agent";
import { formatElapsed } from "../text/elapsed-format.ts";
import {
	getEntries,
	readSessionEntryLike,
	type SessionContentBlock,
	type SessionEntryLike,
	type SessionMessageLike,
	type SessionUsage,
} from "../session/session.ts";
import { getSubagentActivityStartIndex } from "../session/session-files.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";
import type { SubagentCompletionStatus } from "../types.ts";
import { buildDetailSection, type DetailRow } from "./detail-section.ts";
import { compactCount, firstLine } from "../text/overlay-rows.ts";

export interface CompletedSessionStats {
	messages: number;
	toolUses: number;
	contextTokens: number;
	inputTokens: number;
	outputTokens: number;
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
	status: SubagentCompletionStatus;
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

const EXECUTION_ROWS: ReadonlyArray<DetailRow<CompletedRuntimeArgs>> = [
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
	return buildDetailSection("Execution", EXECUTION_ROWS, args);
}

type StoredResult = Partial<Pick<CustomMessageEntry, "content" | "details">> & { type: string; customType?: string };

function recoveredStatus(rawStatus: string | undefined, exitCode: JsonValue | undefined) {
	if (rawStatus === "completed" || rawStatus === "cancelled" || rawStatus === "failed") return rawStatus;

	return (exitCode === 0 ? "completed" : "failed") satisfies SubagentCompletionStatus;
}

export function recoverResultDetails(entry: StoredResult) {
	if (entry.type !== "custom_message" || entry.customType !== "subagent_result") return undefined;
	const details: JsonValue = parseJson(JSON.stringify(entry.details ?? null));

	if (!isJsonObject(details)) return undefined;
	const name = readJsonString(details.name);
	const id = readJsonString(details.id) ?? name;

	if (!id || !name) return undefined;

	return {
		id,
		name,
		agent: readJsonString(details.agent),
		status: recoveredStatus(readJsonString(details.status), details.exitCode),
		exitCode: readJsonNumber(details.exitCode),
		elapsed: readJsonNumber(details.elapsed),
		sessionFile: readJsonString(details.sessionFile),
		errorMessage: readJsonString(details.errorMessage),
	};
}

export function recoverSummary({ content = "" }: StoredResult) {
	if (Array.isArray(content)) return "completed";
	const [, afterHeader = content] = content.split("\n\n", 2);

	return firstLine(afterHeader, 90) || "completed";
}
