import { Type } from "typebox";
import { Value } from "typebox/value";
import { isSubagentLaunchMarker } from "../session/session-files.ts";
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

interface ActivityFold {
	messageCount: number;
	toolUses: number;
	totalTokens: number;
	lastAssistant: SessionMessageLike | null;
	lastAssistantWithUsage: SessionMessageLike | null;
}

interface RunFold {
	lastAssistant: SessionMessageLike | null;
	pendingTools: Map<string, string>;
	sawMessage: boolean;
	lastMessageAt: number | undefined;
}

export interface SessionStatsFold {
	entries: number;
	// WARNING: a resume writes its launch marker after its child starts, or none; launchEntryCount is where its run began.
	runStartIndex: number;
	activity: ActivityFold;
	run: RunFold;
}

function emptyActivity() {
	return {
		messageCount: 0,
		toolUses: 0,
		totalTokens: 0,
		lastAssistant: null,
		lastAssistantWithUsage: null,
	} satisfies ActivityFold;
}

function emptyRun() {
	return {
		lastAssistant: null,
		pendingTools: new Map(),
		sawMessage: false,
		lastMessageAt: undefined,
	} satisfies RunFold;
}

export function createSessionStatsFold(launchEntryCount = 0) {
	return {
		entries: 0,
		runStartIndex: launchEntryCount,
		activity: emptyActivity(),
		run: emptyRun(),
	} satisfies SessionStatsFold;
}

function toolCallName(block: SessionContentBlock) {
	return Value.Check(STRING_SCHEMA, block.name) ? block.name : "tool";
}

function assistantToolCalls(message: SessionMessageLike) {
	const calls = new Map<string, string>();

	if (!Array.isArray(message.content)) return calls;

	for (const block of message.content) {
		if (block?.type !== "toolCall" || !Value.Check(STRING_SCHEMA, block.id)) continue;
		calls.set(block.id, toolCallName(block));
	}

	return calls;
}

function entryTime(entry: SessionEntryLike) {
	if (!Value.Check(STRING_SCHEMA, entry.timestamp)) return undefined;
	const time = Date.parse(entry.timestamp);

	return Number.isNaN(time) ? undefined : time;
}

function foldActivity(activity: ActivityFold, message: SessionMessageLike | undefined) {
	const role = message?.role;

	if (role === "toolResult") {
		activity.toolUses++;

		return;
	}

	activity.messageCount++;

	if (role !== "assistant" || !message) return;
	activity.lastAssistant = message;

	if (message.usage) {
		activity.lastAssistantWithUsage = message;
		activity.totalTokens += usageTotalTokens(message.usage);
	}
}

// WARNING: Pi writes a parallel batch's results together at its end, so until then the newest message is the call itself.
function foldRun(run: RunFold, entry: SessionEntryLike) {
	const message = entry.message;
	run.sawMessage = true;
	run.lastMessageAt = entryTime(entry);

	if (message?.role === "assistant") {
		run.lastAssistant = message;
		run.pendingTools = assistantToolCalls(message);
	} else if (message?.role === "toolResult" && Value.Check(STRING_SCHEMA, message.toolCallId)) {
		run.pendingTools.delete(message.toolCallId);
	}
}

export function foldSessionEntry(fold: SessionStatsFold, entry: SessionEntryLike | null) {
	const index = fold.entries++;

	if (!entry) return;

	if (isSubagentLaunchMarker(entry)) {
		fold.activity = emptyActivity();

		if (fold.runStartIndex === 0) fold.run = emptyRun();

		return;
	}

	if (entry.type !== "message") return;
	foldActivity(fold.activity, entry.message);

	if (index >= fold.runStartIndex) foldRun(fold.run, entry);
}

// WARNING: Pi's session loader skips a malformed line, and launchEntryCount counts it; skip it here too, never stop at it.
export function foldSessionLine(fold: SessionStatsFold, line: string) {
	if (!line.trim()) return;
	let entry: SessionEntryLike | null;

	try {
		entry = JSON.parse(line);
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;
		entry = null;
	}

	foldSessionEntry(fold, entry);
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

export function sessionStatsOf(fold: SessionStatsFold, runStart: number) {
	const { activity, run } = fold;
	const lastAssistantText = lastAssistantTextOf(run.lastAssistant);

	return {
		messageCount: activity.messageCount,
		toolUses: activity.toolUses,
		totalTokens: activity.totalTokens,
		contextSource: activity.lastAssistantWithUsage ?? activity.lastAssistant,
		lastAssistantText,
		pendingToolCount: run.pendingTools.size,
		activity:
			terminalActivity(run.lastAssistant) ?? describeActivity([...run.pendingTools.values()], lastAssistantText),
		startedAt: run.sawMessage ? run.lastMessageAt : runStart,
	};
}
