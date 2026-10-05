import type { AssistantMessage, StopReason, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import type { AgentLoopMessage } from "../../src/auto-exit.ts";

type CustomMessage = Extract<AgentLoopMessage, { role: "custom" }>;

type BashExecutionMessage = Extract<AgentLoopMessage, { role: "bashExecution" }>;

const FIXTURE_TIMESTAMP_MS = 1_700_000_000_000;

const ZERO_USAGE: AssistantMessage["usage"] = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A complete pi-ai assistant message that ended with `stopReason`. */
export function assistantMessage(stopReason: StopReason, errorMessage?: string, outputTokens = 0): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-completions",
		provider: "openai",
		model: "gpt-test",
		usage: { ...ZERO_USAGE, output: outputTokens, totalTokens: outputTokens },
		stopReason,
		errorMessage,
		timestamp: FIXTURE_TIMESTAMP_MS,
	};
}

/** A complete pi-ai user message carrying one text block. */
export function userMessageWithText(text: string): UserMessage {
	return { role: "user", content: [{ type: "text", text }], timestamp: FIXTURE_TIMESTAMP_MS };
}

export function userMessage(): UserMessage {
	return { role: "user", content: [], timestamp: FIXTURE_TIMESTAMP_MS };
}

export function toolResultMessage(): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [],
		isError: false,
		timestamp: FIXTURE_TIMESTAMP_MS,
	};
}

/** The SDK agent loop also carries these roles; auto-exit must scan past them. */
export function customMessage(): CustomMessage {
	return { role: "custom", customType: "fixture", content: "note", display: false, timestamp: FIXTURE_TIMESTAMP_MS };
}

export function bashExecutionMessage(): BashExecutionMessage {
	return {
		role: "bashExecution",
		command: "true",
		output: "",
		exitCode: 0,
		cancelled: false,
		truncated: false,
		timestamp: FIXTURE_TIMESTAMP_MS,
	};
}
