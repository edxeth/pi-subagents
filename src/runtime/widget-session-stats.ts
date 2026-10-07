import { Type } from "typebox";
import { Value } from "typebox/value";
import type { SessionContentBlock, SessionEntryLike, SessionMessageLike, SessionUsage } from "../types.ts";
import { firstNonEmptyLine } from "./widget-format.ts";

const STRING_SCHEMA = Type.String();

/** Snapshot total: the native totalTokens when present, else the sum of the parts. */
function usageTotalTokens(usage: SessionUsage): number {
	return (
		usage.totalTokens ?? (usage.input ?? 0) + (usage.output ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0)
	);
}

/** Context snapshot of one message, or undefined when it carries no usage. */
export function contextTokensOf(message: SessionMessageLike | null | undefined): number | undefined {
	return message?.usage ? usageTotalTokens(message.usage) : undefined;
}

/** Parse JSONL session lines, stopping at the first malformed line (a truncated write). */
export function parseSessionEntries(lines: string[]): SessionEntryLike[] {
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

/** Session-derived counters for the entries from the subagent's activity start onward. */
export interface SessionSummary {
	messageCount: number;
	toolUses: number;
	totalTokens: number;
	lastAssistant: SessionMessageLike | null;
	lastAssistantWithUsage: SessionMessageLike | null;
	lastAssistantIndex: number;
}

/** Running snapshot cursors over the transcript's latest assistant message. */
interface AssistantSnapshot {
	lastAssistant: SessionMessageLike | null;
	lastAssistantWithUsage: SessionMessageLike | null;
	lastAssistantIndex: number;
	totalTokens: number;
}

/** Record an assistant message as the latest; its usage extends the token total. */
function takeAssistantSnapshot(message: SessionMessageLike, index: number, snapshot: AssistantSnapshot): void {
	snapshot.lastAssistant = message;
	snapshot.lastAssistantIndex = index;
	const usage = message.usage;

	if (usage) {
		snapshot.lastAssistantWithUsage = message;
		snapshot.totalTokens += usageTotalTokens(usage);
	}
}

/**
 * Walk the transcript once. A `message`-typed entry whose `message` is missing
 * or JSON null still counts as a message — only a `toolResult` role counts as a
 * tool use, and only an assistant message advances the usage snapshot.
 */
export function summarizeMessages(entries: SessionEntryLike[], activityStartIndex: number): SessionSummary {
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

		// An assistant role implies a message object; null/missing messages are plain messages.
		const message = entry.message;

		if (role === "assistant" && message) takeAssistantSnapshot(message, i, snapshot);
	}

	return { messageCount, toolUses, ...snapshot };
}

/** The block's tool name when it is a string, else the neutral label. */
function toolCallName(block: SessionContentBlock): string {
	return Value.Check(STRING_SCHEMA, block.name) ? block.name : "tool";
}

/** Validated id/name pairs of the last assistant message's tool calls. */
function assistantToolCalls(message: SessionMessageLike): Array<{ id: string; name: string }> {
	if (!Array.isArray(message.content)) return [];

	const calls: Array<{ id: string; name: string }> = [];

	for (const block of message.content) {
		if (block?.type !== "toolCall" || !Value.Check(STRING_SCHEMA, block.id)) continue;
		calls.push({ id: block.id, name: toolCallName(block) });
	}

	return calls;
}

/**
 * Remove calls a later toolResult has resolved. Only entries from `from` on
 * count: results before the last assistant message belong to earlier turns.
 */
function deleteResolvedToolCalls(pending: Map<string, string>, entries: SessionEntryLike[], from: number): void {
	for (let i = from; i < entries.length; i++) {
		const entry = entries[i];
		const message = entry?.message;

		if (entry?.type === "message" && message?.role === "toolResult" && Value.Check(STRING_SCHEMA, message.toolCallId)) {
			pending.delete(message.toolCallId);
		}
	}
}

/** Tool calls of the last assistant message that no later toolResult has resolved. */
export function pendingToolCalls(
	entries: SessionEntryLike[],
	lastAssistant: SessionMessageLike | null,
	lastAssistantIndex: number,
	activityStartIndex: number,
): Map<string, string> {
	const pending = new Map<string, string>();

	if (lastAssistantIndex < 0 || !Array.isArray(lastAssistant?.content)) return pending;

	for (const call of assistantToolCalls(lastAssistant)) {
		pending.set(call.id, call.name);
	}

	deleteResolvedToolCalls(pending, entries, Math.max(lastAssistantIndex + 1, activityStartIndex));

	return pending;
}

/** Trimmed text of the last assistant message, or "" without text blocks. */
export function lastAssistantTextOf(message: SessionMessageLike | null): string {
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

/** Activity label for a stopped turn; undefined keeps the live activity. */
export function terminalActivity(message: SessionMessageLike | null): string | undefined {
	const stopReason = message?.stopReason;

	return stopReason === "aborted"
		? "interrupted"
		: stopReason === "error"
			? message?.errorMessage
				? `error: ${firstNonEmptyLine(message.errorMessage, 60)}`
				: "error"
			: undefined;
}
