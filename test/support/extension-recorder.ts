import {
	createEventBus,
	type AfterProviderResponseEvent,
	type AgentBeforeSettleEvent,
	type AgentBeforeSettleEventResult,
	type AgentEndEvent,
	type AgentSettledEvent,
	type AgentStartEvent,
	type BeforeAgentStartEvent,
	type BeforeAgentStartEventResult,
	type BeforeProviderHeadersEvent,
	type BeforeProviderRequestEvent,
	type BeforeProviderRequestEventResult,
	type CacheWarmingDecisionEvent,
	type CacheWarmingDecisionEventResult,
	type ContextEvent,
	type ContextEventResult,
	type ContextWithSystemEvent,
	type EventBus,
	type ExecOptions,
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionEvent,
	type ExtensionHandler,
	type InputEvent,
	type InputEventResult,
	type MarkdownTransformer,
	type McpServersChangeEvent,
	type MessageEndEvent,
	type MessageEndEventResult,
	type MessageRenderer,
	type MessageStartEvent,
	type MessageUpdateEvent,
	type ModelSelectEvent,
	type ProjectTrustContext,
	type ProjectTrustEvent,
	type ProjectTrustEventResult,
	type ProjectTrustHandler,
	type ProviderStreamEvent,
	type ResourcesDiscoverEvent,
	type ResourcesDiscoverResult,
	type SessionBeforeCompactEvent,
	type SessionBeforeCompactResult,
	type SessionBeforeForkEvent,
	type SessionBeforeForkResult,
	type SessionBeforeSwitchEvent,
	type SessionBeforeSwitchResult,
	type SessionBeforeTreeEvent,
	type SessionBeforeTreeResult,
	type SessionCompactEvent,
	type SessionCompactFailedEvent,
	type SessionInfoChangedEvent,
	type SessionShutdownEvent,
	type SessionStartEvent,
	type SessionTreeEvent,
	type SourceInfo,
	type ThinkingLevelSelectEvent,
	type ToolCallEvent,
	type ToolCallEventResult,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolResultEvent,
	type ToolResultEventResult,
	type TurnEndEvent,
	type TurnEndEventResult,
	type TurnStartEvent,
	type UIPromptEndEvent,
	type UIPromptStartEvent,
	type UsageRecord,
	type UserBashEvent,
	type UserBashEventResult,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentToolResult, AgentToolUpdateCallback } from "@earendil-works/pi-coding-agent";
import type { Provider } from "@earendil-works/pi-ai/models";
import type { Static, TSchema } from "typebox";
import { Type } from "typebox";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import type { ToolRenderResultOptions, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";

type EventName = ExtensionEvent["type"];

type ToolRenderContextLike = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

export interface RecordedTool<TParams extends TSchema = TSchema> {
	name: string;
	label: string;
	description: string;
	promptSnippet?: string;
	promptGuidelines?: string[];
	exposure?: ToolExposure;
	parameters: TParams;
	outputSchema?: TSchema;
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<unknown>>;
	renderCall?(this: void, args: Static<TParams>, theme: Theme, context: ToolRenderContextLike): Component;
	renderResult?(
		this: void,
		result: AgentToolResult<unknown>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRenderContextLike,
	): Component;
}

export type CustomMessageLike = Parameters<MessageRenderer>[0];

export type ExtensionEventHandlerResult =
	| ProjectTrustEventResult
	| ResourcesDiscoverResult
	| SessionBeforeSwitchResult
	| SessionBeforeForkResult
	| SessionBeforeCompactResult
	| SessionBeforeTreeResult
	| ContextEventResult
	| CacheWarmingDecisionEventResult
	| BeforeAgentStartEventResult
	| TurnEndEventResult
	| MessageEndEventResult
	| ToolCallEventResult
	| ToolResultEventResult
	| UserBashEventResult
	| InputEventResult
	| undefined
	| void;

type HandlerBody = (
	event: never,
	ctx: ExtensionContext,
) => ExtensionEventHandlerResult | Promise<ExtensionEventHandlerResult>;

type ExtensionCommandContextAlias = Parameters<ExtensionAPI["registerCommand"]>[1]["handler"] extends (
	args: never,
	ctx: infer C,
) => void
	? C
	: never;

type ProviderConfigAlias = Parameters<ExtensionAPI["registerProvider"]>[1];

export type RecordedEntryData = { sentThresholds: number[] } | { reason: string };

function eventKey(event: ExtensionEvent) {
	return event.type;
}

const RECORDER_SOURCE_INFO: SourceInfo = {
	path: "recorder",
	source: "recorder",
	scope: "temporary",
	origin: "top-level",
};

export class ExtensionRecorder implements ExtensionAPI {
	readonly handlers = new Map<string, HandlerBody[]>();

	readonly tools = new Map<string, RecordedTool>();

	readonly builtinToolNames = new Set<string>();

	readonly commands = new Map<
		string,
		{ description?: string; handler: (args: string, ctx: ExtensionCommandContextAlias) => Promise<void> | void }
	>();

	readonly shortcuts = new Map<
		Parameters<ExtensionAPI["registerShortcut"]>[0],
		{ description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }
	>();

	readonly messageRenderers = new Map<string, MessageRenderer<never>>();

	readonly entryRenderers = new Map<string, Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>();

	readonly sentMessages: Array<{
		message: {
			customType: string;
			content: Parameters<MessageRenderer>[0]["content"];
			display: boolean;
			details?: unknown;
		};
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" };
	}> = [];

	readonly sentUserMessages: Array<{
		content: Parameters<ExtensionAPI["sendUserMessage"]>[0];
		options?: Parameters<ExtensionAPI["sendUserMessage"]>[1];
	}> = [];

	readonly appendedEntries: Array<{ customType: string; data?: RecordedEntryData }> = [];
	readonly appendedUsage: UsageRecord[] = [];

	readonly sessionNames: string[] = [];

	readonly labels = new Map<string, string | undefined>();

	readonly events: EventBus = createEventBus();

	readonly settingsManager = SettingsManager.inMemory();

	private activeToolNames: string[] = [];

	on(event: "project_trust", handler: ProjectTrustHandler): () => void;
	on(
		event: "resources_discover",
		handler: ExtensionHandler<ResourcesDiscoverEvent, ResourcesDiscoverResult>,
	): () => void;
	on(event: "session_start", handler: ExtensionHandler<SessionStartEvent>): () => void;
	on(event: "session_info_changed", handler: ExtensionHandler<SessionInfoChangedEvent>): () => void;
	on(
		event: "session_before_switch",
		handler: ExtensionHandler<SessionBeforeSwitchEvent, SessionBeforeSwitchResult>,
	): () => void;
	on(
		event: "session_before_fork",
		handler: ExtensionHandler<SessionBeforeForkEvent, SessionBeforeForkResult>,
	): () => void;
	on(
		event: "session_before_compact",
		handler: ExtensionHandler<SessionBeforeCompactEvent, SessionBeforeCompactResult>,
	): () => void;
	on(event: "session_compact", handler: ExtensionHandler<SessionCompactEvent>): () => void;
	on(event: "session_compact_failed", handler: ExtensionHandler<SessionCompactFailedEvent>): () => void;
	on(event: "session_shutdown", handler: ExtensionHandler<SessionShutdownEvent>): () => void;
	on(event: "mcp_servers_change", handler: ExtensionHandler<McpServersChangeEvent>): () => void;
	on(
		event: "session_before_tree",
		handler: ExtensionHandler<SessionBeforeTreeEvent, SessionBeforeTreeResult>,
	): () => void;
	on(event: "session_tree", handler: ExtensionHandler<SessionTreeEvent>): () => void;
	on(event: "context", handler: ExtensionHandler<ContextEvent, ContextEventResult>): () => void;
	on(event: "context_with_system", handler: ExtensionHandler<ContextWithSystemEvent, ContextEventResult>): () => void;
	on(
		event: "cache_warming_decision",
		handler: ExtensionHandler<CacheWarmingDecisionEvent, CacheWarmingDecisionEventResult>,
	): () => void;
	on(
		event: "before_provider_request",
		handler: ExtensionHandler<BeforeProviderRequestEvent, BeforeProviderRequestEventResult>,
	): () => void;
	on(event: "before_provider_headers", handler: ExtensionHandler<BeforeProviderHeadersEvent>): () => void;
	on(event: "after_provider_response", handler: ExtensionHandler<AfterProviderResponseEvent>): () => void;
	on(event: "provider_stream_event", handler: ExtensionHandler<ProviderStreamEvent>): () => void;
	on(
		event: "before_agent_start",
		handler: ExtensionHandler<BeforeAgentStartEvent, BeforeAgentStartEventResult>,
	): () => void;
	on(event: "agent_start", handler: ExtensionHandler<AgentStartEvent>): () => void;
	on(event: "agent_end", handler: ExtensionHandler<AgentEndEvent>): () => void;
	on(
		event: "agent_before_settle",
		handler: ExtensionHandler<AgentBeforeSettleEvent, AgentBeforeSettleEventResult>,
	): () => void;
	on(event: "agent_settled", handler: ExtensionHandler<AgentSettledEvent>): () => void;
	on(event: "ui_prompt_start", handler: ExtensionHandler<UIPromptStartEvent>): () => void;
	on(event: "ui_prompt_end", handler: ExtensionHandler<UIPromptEndEvent>): () => void;
	on(event: "turn_start", handler: ExtensionHandler<TurnStartEvent>): () => void;
	on(event: "turn_end", handler: ExtensionHandler<TurnEndEvent, TurnEndEventResult>): () => void;
	on(event: "message_start", handler: ExtensionHandler<MessageStartEvent>): () => void;
	on(event: "message_update", handler: ExtensionHandler<MessageUpdateEvent>): () => void;
	on(event: "message_end", handler: ExtensionHandler<MessageEndEvent, MessageEndEventResult>): () => void;
	on(event: "tool_execution_start", handler: ExtensionHandler<ToolExecutionStartEvent>): () => void;
	on(event: "tool_execution_update", handler: ExtensionHandler<ToolExecutionUpdateEvent>): () => void;
	on(event: "tool_execution_end", handler: ExtensionHandler<ToolExecutionEndEvent>): () => void;
	on(event: "model_select", handler: ExtensionHandler<ModelSelectEvent>): () => void;
	on(event: "thinking_level_select", handler: ExtensionHandler<ThinkingLevelSelectEvent>): () => void;
	on(event: "tool_call", handler: ExtensionHandler<ToolCallEvent, ToolCallEventResult>): () => void;
	on(event: "tool_result", handler: ExtensionHandler<ToolResultEvent, ToolResultEventResult>): () => void;
	on(event: "user_bash", handler: ExtensionHandler<UserBashEvent, UserBashEventResult>): () => void;
	on(event: "input", handler: ExtensionHandler<InputEvent, InputEventResult>): () => void;
	on(event: EventName, handler: HandlerBody): () => void;
	on(event: EventName, handler: HandlerBody) {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);

		return () => {};
	}

	emitFirst(event: SessionShutdownEvent, ctx: ExtensionContext, count: number): void;
	emitFirst(event: never, ctx: ExtensionContext, count: number): void;
	emitFirst(event: never, ctx: ExtensionContext, count: number) {
		for (const handler of (this.handlers.get(eventKey(event)) ?? []).slice(0, count)) void handler(event, ctx);
	}

	emit(event: ProjectTrustEvent & { type: "project_trust" }, ctx: ProjectTrustContext): void;
	emit(event: SessionStartEvent, ctx: ExtensionContext): void;
	emit(event: SessionShutdownEvent, ctx: ExtensionContext): void;
	emit(event: UserBashEvent, ctx: ExtensionContext): void;
	emit(event: BeforeAgentStartEvent, ctx: ExtensionContext): void;
	emit(event: AgentStartEvent, ctx: ExtensionContext): void;
	emit(event: AgentEndEvent, ctx: ExtensionContext): void;
	emit(event: AgentSettledEvent, ctx: ExtensionContext): void;
	emit(event: TurnStartEvent, ctx: ExtensionContext): void;
	emit(event: TurnEndEvent, ctx: ExtensionContext): void;
	emit(event: MessageEndEvent, ctx: ExtensionContext): void;
	emit(event: ToolCallEvent, ctx: ExtensionContext): void;
	emit(event: ToolResultEvent, ctx: ExtensionContext): void;
	emit(event: ToolExecutionStartEvent, ctx: ExtensionContext): void;
	emit(event: ToolExecutionEndEvent, ctx: ExtensionContext): void;
	emit(event: ToolExecutionUpdateEvent, ctx: ExtensionContext): void;
	emit(event: MessageStartEvent, ctx: ExtensionContext): void;
	emit(event: MessageUpdateEvent, ctx: ExtensionContext): void;
	emit(event: SessionCompactFailedEvent, ctx: ExtensionContext): void;
	emit(event: ThinkingLevelSelectEvent, ctx: ExtensionContext): void;
	emit(event: InputEvent, ctx: ExtensionContext): void;
	emit(event: SessionBeforeCompactEvent, ctx: ExtensionContext): void;
	emit(event: SessionCompactEvent, ctx: ExtensionContext): void;
	emit(event: SessionTreeEvent, ctx: ExtensionContext): void;
	emit(event: never, ctx: ExtensionContext): void;
	emit(event: never, ctx: ExtensionContext) {
		for (const handler of this.handlers.get(eventKey(event)) ?? []) void handler(event, ctx);
	}

	emitAndCollect(
		event: BeforeAgentStartEvent,
		ctx: ExtensionContext,
	): Promise<Array<BeforeAgentStartEventResult | undefined>>;
	emitAndCollect(event: SessionShutdownEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: SessionStartEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: AgentStartEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: AgentEndEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: AgentSettledEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: ToolCallEvent, ctx: ExtensionContext): Promise<Array<ToolCallEventResult | undefined>>;
	emitAndCollect(event: ToolResultEvent, ctx: ExtensionContext): Promise<Array<ToolResultEventResult | undefined>>;
	emitAndCollect(event: InputEvent, ctx: ExtensionContext): Promise<Array<InputEventResult | undefined>>;
	emitAndCollect(event: TurnStartEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: TurnEndEvent, ctx: ExtensionContext): Promise<Array<TurnEndEventResult | undefined>>;
	emitAndCollect(event: MessageEndEvent, ctx: ExtensionContext): Promise<Array<MessageEndEventResult | undefined>>;
	emitAndCollect(
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<Array<AgentBeforeSettleEventResult | undefined>>;
	emitAndCollect(event: ContextEvent, ctx: ExtensionContext): Promise<Array<ContextEventResult | undefined>>;
	emitAndCollect(event: never, ctx: ExtensionContext): Promise<Array<ExtensionEventHandlerResult>>;
	emitAndCollect(event: never, ctx: ExtensionContext) {
		const results = (this.handlers.get(eventKey(event)) ?? []).map((handler) => Promise.resolve(handler(event, ctx)));

		return Promise.all(results);
	}

	registerTool<TParams extends TSchema, TDetails = unknown, TState = unknown>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	) {
		this.tools.set(tool.name, tool);
	}

	registerCommand(
		name: string,
		options: {
			description?: string;
			handler: (args: string, ctx: ExtensionCommandContextAlias) => Promise<void> | void;
		},
	) {
		this.commands.set(name, options);
	}

	registerShortcut(
		shortcut: Parameters<ExtensionAPI["registerShortcut"]>[0],
		options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void },
	) {
		this.shortcuts.set(shortcut, options);
	}

	registerFlag() {
		throw new Error("registerFlag is not available on ExtensionRecorder");
	}

	getFlag() {
		return undefined;
	}

	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>) {
		this.messageRenderers.set(customType, renderer);
	}

	renderCustomMessage(
		customType: string,
		message: Parameters<MessageRenderer>[0],
		options: Parameters<MessageRenderer>[1],
		theme: Parameters<MessageRenderer>[2],
	): ReturnType<MessageRenderer>;
	renderCustomMessage(
		customType: string,
		message: never,
		options: Parameters<MessageRenderer<never>>[1],
		theme: Parameters<MessageRenderer<never>>[2],
	) {
		return this.messageRenderers.get(customType)?.(message, options, theme);
	}

	registerMarkdownTransformer(_transformer: MarkdownTransformer) {
		throw new Error("registerMarkdownTransformer is not available on ExtensionRecorder");
	}

	registerEntryRenderer<T = unknown>(
		customType: string,
		renderer: Parameters<ExtensionAPI["registerEntryRenderer"]>[1] & MessageRenderer<T>,
	) {
		this.entryRenderers.set(customType, renderer);
	}

	readonly toolRendererResolvers: Parameters<ExtensionAPI["registerToolRenderer"]>[0][] = [];

	registerToolRenderer(resolver: Parameters<ExtensionAPI["registerToolRenderer"]>[0]) {
		this.toolRendererResolvers.push(resolver);
	}

	sendMessage(
		message: {
			customType: string;
			content: Parameters<MessageRenderer>[0]["content"];
			display: boolean;
			details?: unknown;
		},
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" },
	) {
		this.sentMessages.push({ message, options });
	}

	sendUserMessage(
		content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
		options?: Parameters<ExtensionAPI["sendUserMessage"]>[1],
	) {
		this.sentUserMessages.push({ content, options });
	}

	appendEntry<T>(customType: string, data: T & RecordedEntryData): void;
	appendEntry(customType: string, data?: RecordedEntryData) {
		this.appendedEntries.push({ customType, data });
	}

	appendUsage(record: UsageRecord) {
		this.appendedUsage.push(record);
	}

	setSessionName(name: string) {
		this.sessionNames.push(name);
	}

	getSessionName() {
		return this.sessionNames.at(-1);
	}

	setLabel(entryId: string, label: string | undefined) {
		this.labels.set(entryId, label);
	}

	exec(_command: string, _args: string[], _options?: ExecOptions) {
		return Promise.reject(new Error("exec is not available on ExtensionRecorder"));
	}

	getActiveTools() {
		return [...this.activeToolNames];
	}

	getAllTools() {
		const builtins = [...this.builtinToolNames].flatMap((name) =>
			this.tools.has(name)
				? []
				: [
						{
							name,
							description: `Pi's built-in ${name}`,
							parameters: Type.Object({}),
							promptGuidelines: undefined,
							exposure: "direct" as const,
							sourceInfo: { ...RECORDER_SOURCE_INFO, path: `builtin:${name}`, source: "builtin" },
						},
					],
		);

		return [...builtins, ...this.registeredToolInfos()];
	}

	private registeredToolInfos() {
		return [...this.tools.values()].map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: Type.Object({}),
			promptGuidelines: undefined,
			exposure: "direct" as const,
			sourceInfo: RECORDER_SOURCE_INFO,
		}));
	}

	getSettings() {
		return this.settingsManager.getSettings();
	}

	setActiveTools(toolNames: string[]) {
		this.activeToolNames = [...toolNames];
	}

	getCommands() {
		return [];
	}

	setModel() {
		return Promise.reject(new Error("setModel is not available on ExtensionRecorder"));
	}

	getThinkingLevel() {
		return "off" as const;
	}

	setThinkingLevel(_level: Parameters<ExtensionAPI["setThinkingLevel"]>[0]) {
		throw new Error("setThinkingLevel is not available on ExtensionRecorder");
	}

	registerProvider(provider: Provider): void;
	registerProvider(name: string, config: ProviderConfigAlias): void;
	registerProvider(_providerOrName: Provider | string, _config?: ProviderConfigAlias) {
		throw new Error("registerProvider is not available on ExtensionRecorder");
	}

	unregisterProvider(_name: string) {
		throw new Error("unregisterProvider is not available on ExtensionRecorder");
	}

	registerMcpServer(_name: string, _config: Parameters<ExtensionAPI["registerMcpServer"]>[1]) {
		throw new Error("registerMcpServer is not available on ExtensionRecorder");
	}

	unregisterMcpServer(_name: string) {
		throw new Error("unregisterMcpServer is not available on ExtensionRecorder");
	}

	getMcpServers() {
		return [];
	}

	registerVirtualModel(_model: Parameters<ExtensionAPI["registerVirtualModel"]>[0]) {
		throw new Error("registerVirtualModel is not available on ExtensionRecorder");
	}

	unregisterVirtualModel(_provider: string, _id: string) {
		throw new Error("unregisterVirtualModel is not available on ExtensionRecorder");
	}

	get api() {
		return this;
	}
}
