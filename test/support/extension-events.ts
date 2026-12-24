import type { JsonObject, JsonValue } from "../../src/session/session-json.ts";
import { DEFAULT_COMPACTION_SETTINGS } from "@earendil-works/pi-coding-agent";
import type {
	AgentBeforeSettleEvent,
	AgentEndEvent,
	AgentStartEvent,
	BeforeAgentStartEvent,
	InputEvent,
	MessageEndEvent,
	SessionBeforeCompactEvent,
	SessionBoundaryDraft,
	SessionCompactEvent,
	SessionShutdownEvent,
	SessionStartEvent,
	ToolCallEvent,
	ToolExecutionEndEvent,
	ToolResultEvent,
	TurnEndEvent,
	TurnStartEvent,
} from "@earendil-works/pi-coding-agent";

function systemPromptOptions(
	overrides: {
		skills?: BeforeAgentStartEvent["systemPromptOptions"]["skills"];
		selectedTools?: string[];
		appendSystemPrompt?: string;
	} = {},
) {
	const options: BeforeAgentStartEvent["systemPromptOptions"] = {
		cwd: process.cwd(),
		selectedTools: [],
		hiddenTools: [],
		toolSnippets: {},
		toolGuidelines: {},
		promptGuidelines: [],
		appendSystemPrompt: "",
		sections: {},
		contextFiles: [],
		skills: [],
		...overrides,
	};

	return options;
}

export function beforeAgentStartEvent(
	systemPrompt: string,
	options: {
		skills?: BeforeAgentStartEvent["systemPromptOptions"]["skills"];
		selectedTools?: string[];
		appendSystemPrompt?: string;
	} = {},
) {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "Do the task.",
		systemPrompt,
		systemPromptOptions: systemPromptOptions(options),
	} satisfies BeforeAgentStartEvent;
}

export function legacyBeforeAgentStartEvent(
	systemPrompt: string,
	options: {
		skills?: BeforeAgentStartEvent["systemPromptOptions"]["skills"];
		selectedTools?: string[];
		appendSystemPrompt?: string;
	} = {},
) {
	const pi085Options = systemPromptOptions(options);
	Reflect.deleteProperty(pi085Options, "sections");
	Reflect.deleteProperty(pi085Options, "hiddenTools");

	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "Do the task.",
		systemPrompt,
		systemPromptOptions: pi085Options,
	} satisfies BeforeAgentStartEvent;
}

export function agentStartEvent() {
	return { type: "agent_start" } satisfies AgentStartEvent;
}

export function agentEndEvent(messages: AgentEndEvent["messages"]) {
	return { type: "agent_end", messages } satisfies AgentEndEvent;
}

export function messageEndEvent(message: MessageEndEvent["message"]) {
	return { type: "message_end", message } satisfies MessageEndEvent;
}

export function inputEvent(
	streamingBehavior: "steer" | "followUp" | undefined,
	source: InputEvent["source"] = "interactive",
) {
	return { type: "input", text: "operator input", source, streamingBehavior } satisfies InputEvent;
}

export function turnEndEvent(message: TurnEndEvent["message"]) {
	return {
		type: "turn_end",
		entries: [],
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome: "completed",
		turnIndex: 0,
		message,
		toolResults: [],
		messageEntryId: "turn-entry",
		toolResultEntryIds: [],
	} satisfies TurnEndEvent;
}

export function toolCallEvent(toolName: string, input: JsonObject) {
	return { type: "tool_call", toolCallId: "call-1", toolName, input } satisfies ToolCallEvent;
}

type CustomToolResultEvent = Extract<ToolResultEvent, { toolName: string }>;

export function toolResultEvent(details: JsonValue) {
	return {
		type: "tool_result",
		toolCallId: "call-1",
		toolName: "custom",
		input: {},
		content: [],
		isError: false,
		details,
	} satisfies CustomToolResultEvent;
}

export function sessionStartEvent() {
	return { type: "session_start", reason: "startup" } satisfies SessionStartEvent;
}

export function sessionShutdownEvent() {
	return { type: "session_shutdown", reason: "quit" } satisfies SessionShutdownEvent;
}

export function sessionBeforeCompactEvent(signal: AbortSignal) {
	return {
		type: "session_before_compact",
		preparation: {
			firstKeptEntryId: "keep-1",
			messagesToSummarize: [],
			turnPrefixMessages: [],
			isSplitTurn: false,
			tokensBefore: 0,
			settings: DEFAULT_COMPACTION_SETTINGS,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
		},
		branchEntries: [],
		reason: "overflow",
		willRetry: true,
		signal,
	} satisfies SessionBeforeCompactEvent;
}

export function turnStartEvent(turnIndex: number) {
	return { type: "turn_start", turnIndex, timestamp: 1_700_000_000_000 } satisfies TurnStartEvent;
}

export type ToolEndResultPayload = { content: Array<{ type: "text"; text: string }>; terminate?: true };

export function toolExecutionEndEvent(
	toolCallId: string,
	toolName: string,
	result: ToolEndResultPayload,
	isError = false,
) {
	return { type: "tool_execution_end", toolCallId, toolName, result, isError } satisfies ToolExecutionEndEvent;
}

export function sessionCompactEvent() {
	return {
		type: "session_compact",
		compactionEntry: {
			type: "compaction",
			id: "compaction-1",
			parentId: null,
			timestamp: "2026-01-01T00:00:00.000Z",
			summary: "Compacted.",
			firstKeptEntryId: "keep-1",
			tokensBefore: 0,
		},
		fromExtension: false,
		reason: "overflow",
		willRetry: true,
	} satisfies SessionCompactEvent;
}

export function beforeSettleEvent(earlierHandlerDrafts: SessionBoundaryDraft[] = []) {
	return {
		type: "agent_before_settle",
		entries: earlierHandlerDrafts,
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome: "completed",
	} satisfies AgentBeforeSettleEvent;
}
