import { Type } from "typebox";
import { Value } from "typebox/value";
import type { SessionContentBlock, SessionEntryLike, SessionMessageLike, SessionUsage } from "../types.ts";
import { describeActivity, firstNonEmptyLine } from "./widget-format.ts";

const STRING_SCHEMA = Type.String();

function usageTotalTokens(usage: SessionUsage) {
	return (
		usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
	);
}

export function contextTokensOf(message: SessionMessageLike | null | undefined) {
	return message?.usage ? usageTotalTokens(message.usage) : undefined;
}

export function parseSessionEntries(lines: string[]) {
	const entries: SessionEntryLike[] = [];

	for (const line of lines) {
		try {
			entries.push(JSON.parse(line));
		} catch {
			break;
		}
	}

	return entries;
}

interface SessionSummary {
	messageCount: number;
	toolUses: number;
	totalTokens: number;
	lastAssistant: SessionMessageLike | null;
	lastAssistantWithUsage: SessionMessageLike | null;
	lastAssistantIndex: number;
}

interface AssistantSnapshot {
	lastAssistant: SessionMessageLike | null;
	lastAssistantWithUsage: SessionMessageLike | null;
	lastAssistantIndex: number;
	totalTokens: number;
}

function takeAssistantSnapshot(message: SessionMessageLike, index: number, snapshot: AssistantSnapshot) {
	snapshot.lastAssistant = message;
	snapshot.lastAssistantIndex = index;
	const usage = message.usage;

	if (usage) {
		snapshot.lastAssistantWithUsage = message;
		snapshot.totalTokens += usageTotalTokens(usage);
	}
}

export function summarizeMessages(entries: SessionEntryLike[], activityStartIndex: number) {
	const snapshot: AssistantSnapshot = {
		lastAssistant: null,
		lastAssistantWithUsage: null,
		lastAssistantIndex: -1,
		totalTokens: 0,
	};

	let messageCount = 0;
	let toolUses = 0;

	for (let i = activityStartIndex; i < entries.length; i++) {
		const entry = entries[i];

		if (entry?.type !== "message") continue;

		const role = entry.message?.role;

		if (role === "toolResult") {
			toolUses++;
			continue;
		}

		messageCount++;

		const message = entry.message;

		if (role === "assistant" && message) takeAssistantSnapshot(message, i, snapshot);
	}

	return { messageCount, toolUses, ...snapshot } satisfies SessionSummary;
}

function toolCallName(block: SessionContentBlock) {
	return Value.Check(STRING_SCHEMA, block.name) ? block.name : "tool";
}

function assistantToolCalls(message: SessionMessageLike) {
	if (!Array.isArray(message.content)) return [];

	const calls: Array<{ id: string; name: string }> = [];

	for (const block of message.content) {
		if (block?.type !== "toolCall" || !Value.Check(STRING_SCHEMA, block.id)) continue;
		calls.push({ id: block.id, name: toolCallName(block) });
	}

	return calls;
}

function deleteResolvedToolCalls(pending: Map<string, string>, entries: SessionEntryLike[], from: number) {
	for (let i = from; i < entries.length; i++) {
		const entry = entries[i];
		const message = entry?.message;

		if (entry?.type === "message" && message?.role === "toolResult" && Value.Check(STRING_SCHEMA, message.toolCallId)) {
			pending.delete(message.toolCallId);
		}
	}
}

function pendingToolCalls(
	entries: SessionEntryLike[],
	lastAssistant: SessionMessageLike | null,
	lastAssistantIndex: number,
	activityStartIndex: number,
) {
	const pending = new Map<string, string>();

	if (lastAssistantIndex < 0 || !Array.isArray(lastAssistant?.content)) return pending;

	for (const call of assistantToolCalls(lastAssistant)) {
		pending.set(call.id, call.name);
	}

	deleteResolvedToolCalls(pending, entries, Math.max(lastAssistantIndex + 1, activityStartIndex));

	return pending;
}

function entryTime(entry: SessionEntryLike) {
	if (!Value.Check(STRING_SCHEMA, entry.timestamp)) return undefined;
	const time = Date.parse(entry.timestamp);

	return Number.isNaN(time) ? undefined : time;
}

// WARNING: Pi writes a parallel batch's results together at its end, so until then the newest message is the call itself.
function stepStartOf(entries: SessionEntryLike[], activityStartIndex: number, runStart: number) {
	for (let i = entries.length - 1; i >= activityStartIndex; i--) {
		const entry = entries[i];

		if (entry?.type === "message") return entryTime(entry);
	}

	return runStart;
}

function lastAssistantTextOf(message: SessionMessageLike | null) {
	const lastAssistantText = Array.isArray(message?.content)
		? message.content
				.flatMap((block: SessionContentBlock) =>
					block?.type === "text" && Value.Check(STRING_SCHEMA, block.text) ? [block.text.trim()] : [],
				)
				.filter(Boolean)
				.join("\n")
		: "";

	return lastAssistantText;
}

function terminalActivity(message: SessionMessageLike | null) {
	const stopReason = message?.stopReason;

	return stopReason === "aborted"
		? "interrupted"
		: stopReason === "error"
			? message?.errorMessage
				? `error: ${firstNonEmptyLine(message.errorMessage, 60)}`
				: "error"
			: undefined;
}

export function runActivityOf(entries: SessionEntryLike[], runStartIndex: number, runStart: number) {
	const run = summarizeMessages(entries, runStartIndex);
	const pendingTools = pendingToolCalls(entries, run.lastAssistant, run.lastAssistantIndex, runStartIndex);
	const lastAssistantText = lastAssistantTextOf(run.lastAssistant);

	return {
		lastAssistantText,
		pendingToolCount: pendingTools.size,
		activity: terminalActivity(run.lastAssistant) ?? describeActivity([...pendingTools.values()], lastAssistantText),
		startedAt: stepStartOf(entries, runStartIndex, runStart),
	};
}
