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

/** The prompt options `before_agent_start` handlers see, with neutral defaults. */
function systemPromptOptions(
	overrides: {
		skills?: BeforeAgentStartEvent["systemPromptOptions"]["skills"];
		selectedTools?: string[];
		appendSystemPrompt?: string;
	} = {},
): BeforeAgentStartEvent["systemPromptOptions"] {
	return {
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
}

/** A complete `before_agent_start` event carrying the given base prompt. */
export function beforeAgentStartEvent(
	systemPrompt: string,
	options: {
		skills?: BeforeAgentStartEvent["systemPromptOptions"]["skills"];
		selectedTools?: string[];
		appendSystemPrompt?: string;
	} = {},
): BeforeAgentStartEvent {
	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "Do the task.",
		systemPrompt,
		systemPromptOptions: systemPromptOptions(options),
	};
}

/**
 * A `before_agent_start` event as Pi < 0.86 sends it: a pre-assembled prompt
 * and read-only options without `sections`. Handlers can change that prompt
 * only by returning a rewritten `systemPrompt`.
 */
export function legacyBeforeAgentStartEvent(
	systemPrompt: string,
	options: {
		skills?: BeforeAgentStartEvent["systemPromptOptions"]["skills"];
		selectedTools?: string[];
		appendSystemPrompt?: string;
	} = {},
): BeforeAgentStartEvent {
	const legacyOptions = systemPromptOptions(options);
	// The dev dependency's types require `sections` and `hiddenTools`; Pi 0.85
	// omits both, and the child prompt code detects that at runtime.
	Reflect.deleteProperty(legacyOptions, "sections");
	Reflect.deleteProperty(legacyOptions, "hiddenTools");

	return {
		type: "before_agent_start",
		messageType: "user",
		prompt: "Do the task.",
		systemPrompt,
		systemPromptOptions: legacyOptions,
	};
}

/** A complete `agent_start` event. */
export function agentStartEvent(): AgentStartEvent {
	return { type: "agent_start" };
}

/** A complete `agent_end` event carrying the run's messages. */
export function agentEndEvent(messages: AgentEndEvent["messages"]): AgentEndEvent {
	return { type: "agent_end", messages };
}

/** A complete `message_end` event for the finalized message. */
export function messageEndEvent(message: MessageEndEvent["message"]): MessageEndEvent {
	return { type: "message_end", message };
}

/** A complete `input` event with the given delivery mode and source. */
export function inputEvent(
	streamingBehavior: "steer" | "followUp" | undefined,
	source: InputEvent["source"] = "interactive",
): InputEvent {
	return { type: "input", text: "operator input", source, streamingBehavior };
}

/** A complete `turn_end` event whose finalized message carries the given role data. */
export function turnEndEvent(message: TurnEndEvent["message"]): TurnEndEvent {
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
	};
}

/** A complete `tool_call` event for a custom tool invocation. */
export function toolCallEvent(toolName: string, input: JsonObject): ToolCallEvent {
	return { type: "tool_call", toolCallId: "call-1", toolName, input };
}

/** The custom-tool variant of a `tool_result` event. */
type CustomToolResultEvent = Extract<ToolResultEvent, { toolName: string }>;

/** A complete `tool_result` event for a custom tool result. */
export function toolResultEvent(details: JsonValue): CustomToolResultEvent {
	return {
		type: "tool_result",
		toolCallId: "call-1",
		toolName: "custom",
		input: {},
		content: [],
		isError: false,
		details,
	};
}

/** A complete `session_start` event for a fresh child session. */
export function sessionStartEvent(): SessionStartEvent {
	return { type: "session_start", reason: "startup" };
}

/** A complete `session_shutdown` event for a quitting child session. */
export function sessionShutdownEvent(): SessionShutdownEvent {
	return { type: "session_shutdown", reason: "quit" };
}

/** A complete `session_before_compact` event for an overflow-triggered compaction. */
export function sessionBeforeCompactEvent(signal: AbortSignal): SessionBeforeCompactEvent {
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
	};
}

/** A complete `turn_start` event for the turn at the given index. */
export function turnStartEvent(turnIndex: number): TurnStartEvent {
	return { type: "turn_start", turnIndex, timestamp: 1_700_000_000_000 };
}

/** The tool-result payload shape the recovery tests feed `tool_execution_end`. */
export type ToolEndResultPayload = { content: Array<{ type: "text"; text: string }>; terminate?: true };

/** A complete `tool_execution_end` event for a finished tool call. */
export function toolExecutionEndEvent(
	toolCallId: string,
	toolName: string,
	result: ToolEndResultPayload,
	isError = false,
): ToolExecutionEndEvent {
	return { type: "tool_execution_end", toolCallId, toolName, result, isError };
}

/** A complete `session_compact` event for an overflow-recovery compaction. */
export function sessionCompactEvent(): SessionCompactEvent {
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
	};
}

/** A settle boundary event; `entries` holds what earlier handlers at the same boundary drafted. */
export function beforeSettleEvent(entries: SessionBoundaryDraft[] = []): AgentBeforeSettleEvent {
	return {
		type: "agent_before_settle",
		entries,
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome: "completed",
	};
}
