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
	type ExecResult,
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
	type SlashCommandInfo,
	type SourceInfo,
	type ThinkingLevelSelectEvent,
	type ToolCallEvent,
	type ToolCallEventResult,
	type ToolDefinition,
	type ToolExecutionEndEvent,
	type ToolExecutionStartEvent,
	type ToolExecutionUpdateEvent,
	type ToolExposure,
	type ToolInfo,
	type ToolResultEvent,
	type ToolResultEventResult,
	type TurnEndEvent,
	type TurnEndEventResult,
	type TurnStartEvent,
	type UIPromptEndEvent,
	type UIPromptStartEvent,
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

/** The event union `ExtensionAPI["on"]` draws its per-event contracts from. */
type EventName = ExtensionEvent["type"];

/** The render context SDK tool renderers receive, read off the shared tool definition contract. */
type ToolRenderContextLike = Parameters<NonNullable<ToolDefinition["renderCall"]>>[2];

/**
 * The execute surface tests drive on a recorded tool. The parameters stay the
 * tool's own schema static so any registered tool records without a cast.
 */
export interface RecordedTool<TParams extends TSchema = TSchema> {
	name: string;
	label: string;
	description: string;
	/** Optional one-line system-prompt snippet registered with the tool. */
	promptSnippet?: string;
	/** Optional guideline bullets registered with the tool. */
	promptGuidelines?: string[];
	/** How the model reaches the tool; Pi treats an omitted value as `direct`. */
	exposure?: ToolExposure;
	/** The parameter schema the model sees. */
	parameters: TParams;
	/** The schema of the structured result programmatic callers (codemode scripts) receive, when the tool has one. */
	outputSchema?: TSchema;
	execute(
		toolCallId: string,
		params: Static<TParams>,
		signal: AbortSignal | undefined,
		onUpdate: AgentToolUpdateCallback | undefined,
		ctx: ExtensionToolContext,
	): Promise<AgentToolResult<unknown>>;
	/** Optional custom call renderer the tool registered. */
	renderCall?(this: void, args: Static<TParams>, theme: Theme, context: ToolRenderContextLike): Component;
	/** Optional custom result renderer the tool registered. */
	renderResult?(
		this: void,
		result: AgentToolResult<unknown>,
		options: ToolRenderResultOptions,
		theme: Theme,
		context: ToolRenderContextLike,
	): Component;
}

/** The custom-message shape the SDK hands to renderers and `sendMessage`. */
export type CustomMessageLike = Parameters<MessageRenderer>[0];

/** Result union across every `ExtensionAPI` event that lets handlers answer. */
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

/** Data the child extension persists through `appendEntry` under test. */
export type RecordedEntryData = { sentThresholds: number[] } | { reason: string };

/** The event name of any `ExtensionAPI` event, as registered on the recorder. */
function eventKey(event: ExtensionEvent): EventName {
	return event.type;
}

const RECORDER_SOURCE_INFO: SourceInfo = {
	path: "recorder",
	source: "recorder",
	scope: "temporary",
	origin: "top-level",
};

/**
 * A recording stand-in for the `ExtensionAPI` a Pi session hands an extension
 * factory. Event handlers are stored per event in registration order, so
 * `emit` fires every handler an extension installed, not just the last one.
 *
 * Members backed by live-session state (`exec`, `getSettings`, provider and
 * MCP registration, ...) throw: an extension that reaches for them under test
 * fails loudly instead of silently depending on a stub.
 *
 * Every member mirrors its `ExtensionAPI` signature, so `api` hands the
 * recorder to extension factories without a cast and the class keeps the
 * `implements ExtensionAPI` contract the fixture exists to satisfy. `on`,
 * `emit`, and `emitAndCollect` declare the per-event contracts as listed
 * overloads; their shared implementation signatures widen the event to
 * `never`, which keeps one body per contract while runtime events pass
 * through unchanged.
 */
export class ExtensionRecorder implements ExtensionAPI {
	/** Event handlers keyed by event name, in registration order. */
	readonly handlers = new Map<string, HandlerBody[]>();

	/** Tools keyed by the name they were registered under. */
	readonly tools = new Map<string, RecordedTool>();

	/** Pi's built-in tools this session has: `getAllTools` reports one until an extension registers its name, as Pi does. */
	readonly builtinToolNames = new Set<string>();

	/** Commands keyed by the name they were registered under. */
	readonly commands = new Map<
		string,
		{ description?: string; handler: (args: string, ctx: ExtensionCommandContextAlias) => Promise<void> | void }
	>();

	/** Keyboard shortcuts keyed by the shortcut id they were registered under. */
	readonly shortcuts = new Map<
		Parameters<ExtensionAPI["registerShortcut"]>[0],
		{ description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void }
	>();

	/** Custom-message renderers keyed by custom type. */
	readonly messageRenderers = new Map<string, MessageRenderer<never>>();

	/** Custom-entry renderers keyed by custom type. */
	readonly entryRenderers = new Map<string, Parameters<ExtensionAPI["registerEntryRenderer"]>[1]>();

	/** Custom messages the extension sent via `sendMessage`. */
	readonly sentMessages: Array<{
		message: {
			customType: string;
			content: Parameters<MessageRenderer>[0]["content"];
			display: boolean;
			details?: unknown;
		};
		options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" | "nextTurn" };
	}> = [];

	/** User messages the extension sent via `sendUserMessage`. */
	readonly sentUserMessages: Array<{
		content: Parameters<ExtensionAPI["sendUserMessage"]>[0];
		options?: Parameters<ExtensionAPI["sendUserMessage"]>[1];
	}> = [];

	/** Custom entries the extension appended for persistence. */
	readonly appendedEntries: Array<{ customType: string; data?: RecordedEntryData }> = [];

	/** Session display names set via `setSessionName`, in order. */
	readonly sessionNames: string[] = [];

	/** Labels set via `setLabel`, keyed by entry id. */
	readonly labels = new Map<string, string | undefined>();

	readonly events: EventBus = createEventBus();

	// Real neutral settings keep honest defaults flows (feature defaults read from
	// settings) alive without a live session; tests that assert on settings values
	// pass their own managers at the boundary under test.
	private readonly settingsManager = SettingsManager.inMemory();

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
	on(event: EventName, handler: HandlerBody): () => void {
		const list = this.handlers.get(event) ?? [];
		list.push(handler);
		this.handlers.set(event, list);

		return () => {};
	}

	/**
	 * Fire only the first `count` handlers for the event, in registration order.
	 * Tests for registration-order contracts (cache lifecycle before main
	 * shutdown) need a partial slice, not the full `emit`.
	 */
	emitFirst(event: SessionShutdownEvent, ctx: ExtensionContext, count: number): void;
	emitFirst(event: never, ctx: ExtensionContext, count: number): void;
	emitFirst(event: never, ctx: ExtensionContext, count: number): void {
		for (const handler of (this.handlers.get(eventKey(event)) ?? []).slice(0, count)) void handler(event, ctx);
	}

	/** Fire every handler registered for the event, in registration order. */
	emit(event: ProjectTrustEvent & { type: "project_trust" }, ctx: ProjectTrustContext): void;
	emit(event: SessionStartEvent, ctx: ExtensionContext): void;
	emit(event: SessionShutdownEvent, ctx: ExtensionContext): void;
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
	emit(event: ToolExecutionStartEvent, ctx: ExtensionContext): void;
	emit(event: MessageStartEvent, ctx: ExtensionContext): void;
	emit(event: MessageUpdateEvent, ctx: ExtensionContext): void;
	emit(event: SessionCompactFailedEvent, ctx: ExtensionContext): void;
	emit(event: ThinkingLevelSelectEvent, ctx: ExtensionContext): void;
	emit(event: InputEvent, ctx: ExtensionContext): void;
	emit(event: SessionBeforeCompactEvent, ctx: ExtensionContext): void;
	emit(event: SessionCompactEvent, ctx: ExtensionContext): void;
	emit(event: SessionTreeEvent, ctx: ExtensionContext): void;
	emit(event: never, ctx: ExtensionContext): void;
	emit(event: never, ctx: ExtensionContext): void {
		for (const handler of this.handlers.get(eventKey(event)) ?? []) void handler(event, ctx);
	}

	/** Fire every handler for the event and settle their results. */
	emitAndCollect(
		event: BeforeAgentStartEvent,
		ctx: ExtensionContext,
	): Promise<Array<BeforeAgentStartEventResult | undefined>>;
	emitAndCollect(event: SessionShutdownEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: SessionStartEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: AgentStartEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: AgentEndEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	/** Settling `agent_settled` handlers matters when a test asserts on their flush side effects. */
	emitAndCollect(event: AgentSettledEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: ToolCallEvent, ctx: ExtensionContext): Promise<Array<ToolCallEventResult | undefined>>;
	emitAndCollect(event: ToolResultEvent, ctx: ExtensionContext): Promise<Array<ToolResultEventResult | undefined>>;
	emitAndCollect(event: InputEvent, ctx: ExtensionContext): Promise<Array<InputEventResult | undefined>>;
	emitAndCollect(event: TurnStartEvent, ctx: ExtensionContext): Promise<Array<undefined>>;
	emitAndCollect(event: TurnEndEvent, ctx: ExtensionContext): Promise<Array<TurnEndEventResult | undefined>>;
	emitAndCollect(event: MessageEndEvent, ctx: ExtensionContext): Promise<Array<MessageEndEventResult | undefined>>;
	/** Boundary handlers return entries and `continue`; tests collect the answers. */
	emitAndCollect(
		event: AgentBeforeSettleEvent,
		ctx: ExtensionContext,
	): Promise<Array<AgentBeforeSettleEventResult | undefined>>;
	/** Context handlers may rewrite the transcript; tests collect the answers. */
	emitAndCollect(event: ContextEvent, ctx: ExtensionContext): Promise<Array<ContextEventResult | undefined>>;
	emitAndCollect(event: never, ctx: ExtensionContext): Promise<Array<ExtensionEventHandlerResult>>;
	emitAndCollect(event: never, ctx: ExtensionContext): Promise<Array<ExtensionEventHandlerResult>> {
		const results = (this.handlers.get(eventKey(event)) ?? []).map((handler) => Promise.resolve(handler(event, ctx)));

		return Promise.all(results);
	}

	registerTool<TParams extends TSchema, TDetails = unknown, TState = unknown>(
		tool: ToolDefinition<TParams, TDetails, TState>,
	): void {
		this.tools.set(tool.name, tool);
	}

	registerCommand(
		name: string,
		options: {
			description?: string;
			handler: (args: string, ctx: ExtensionCommandContextAlias) => Promise<void> | void;
		},
	): void {
		this.commands.set(name, options);
	}

	registerShortcut(
		shortcut: Parameters<ExtensionAPI["registerShortcut"]>[0],
		options: { description?: string; handler: (ctx: ExtensionContext) => Promise<void> | void },
	): void {
		this.shortcuts.set(shortcut, options);
	}

	registerFlag(): void {
		throw new Error("registerFlag is not available on ExtensionRecorder");
	}

	getFlag(): boolean | string | undefined {
		return undefined;
	}

	registerMessageRenderer<T = unknown>(customType: string, renderer: MessageRenderer<T>): void {
		this.messageRenderers.set(customType, renderer);
	}

	/** Render a recorded custom message through the renderer registered for it. */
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
	): ReturnType<MessageRenderer<never>> {
		return this.messageRenderers.get(customType)?.(message, options, theme);
	}

	registerMarkdownTransformer(_transformer: MarkdownTransformer): void {
		throw new Error("registerMarkdownTransformer is not available on ExtensionRecorder");
	}

	registerEntryRenderer<T = unknown>(
		customType: string,
		renderer: Parameters<ExtensionAPI["registerEntryRenderer"]>[1] & MessageRenderer<T>,
	): void {
		this.entryRenderers.set(customType, renderer);
	}

	/** Tool renderer resolvers the extension registered, in registration order. */
	readonly toolRendererResolvers: Parameters<ExtensionAPI["registerToolRenderer"]>[0][] = [];

	registerToolRenderer(resolver: Parameters<ExtensionAPI["registerToolRenderer"]>[0]): void {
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
	): void {
		this.sentMessages.push({ message, options });
	}

	sendUserMessage(
		content: Parameters<ExtensionAPI["sendUserMessage"]>[0],
		options?: Parameters<ExtensionAPI["sendUserMessage"]>[1],
	): void {
		this.sentUserMessages.push({ content, options });
	}

	appendEntry<T>(customType: string, data: T & RecordedEntryData): void;
	appendEntry(customType: string, data?: RecordedEntryData): void {
		this.appendedEntries.push({ customType, data });
	}

	setSessionName(name: string): void {
		this.sessionNames.push(name);
	}

	getSessionName(): string | undefined {
		return this.sessionNames.at(-1);
	}

	setLabel(entryId: string, label: string | undefined): void {
		this.labels.set(entryId, label);
	}

	async exec(_command: string, _args: string[], _options?: ExecOptions): Promise<ExecResult> {
		throw new Error("exec is not available on ExtensionRecorder");
	}

	getActiveTools(): string[] {
		return [...this.activeToolNames];
	}

	getAllTools(): ToolInfo[] {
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

	private registeredToolInfos(): ToolInfo[] {
		return [...this.tools.values()].map((tool) => ({
			name: tool.name,
			description: tool.description,
			parameters: Type.Object({}),
			promptGuidelines: undefined,
			exposure: "direct" as const,
			sourceInfo: RECORDER_SOURCE_INFO,
		}));
	}

	getSettings(): ReturnType<ExtensionAPI["getSettings"]> {
		return this.settingsManager.getSettings();
	}

	setActiveTools(toolNames: string[]): void {
		this.activeToolNames = [...toolNames];
	}

	getCommands(): SlashCommandInfo[] {
		return [];
	}

	async setModel(): Promise<boolean> {
		throw new Error("setModel is not available on ExtensionRecorder");
	}

	/** The thinking levels the mirrored `ExtensionAPI` contract negotiates. */
	getThinkingLevel(): ReturnType<ExtensionAPI["getThinkingLevel"]> {
		return "off";
	}

	setThinkingLevel(_level: Parameters<ExtensionAPI["setThinkingLevel"]>[0]): void {
		throw new Error("setThinkingLevel is not available on ExtensionRecorder");
	}

	registerProvider(provider: Provider): void;
	registerProvider(name: string, config: ProviderConfigAlias): void;
	registerProvider(_providerOrName: Provider | string, _config?: ProviderConfigAlias): void {
		throw new Error("registerProvider is not available on ExtensionRecorder");
	}

	unregisterProvider(_name: string): void {
		throw new Error("unregisterProvider is not available on ExtensionRecorder");
	}

	registerMcpServer(_name: string, _config: Parameters<ExtensionAPI["registerMcpServer"]>[1]): void {
		throw new Error("registerMcpServer is not available on ExtensionRecorder");
	}

	unregisterMcpServer(_name: string): void {
		throw new Error("unregisterMcpServer is not available on ExtensionRecorder");
	}

	getMcpServers(): ReturnType<ExtensionAPI["getMcpServers"]> {
		return [];
	}

	registerVirtualModel(_model: Parameters<ExtensionAPI["registerVirtualModel"]>[0]): void {
		throw new Error("registerVirtualModel is not available on ExtensionRecorder");
	}

	unregisterVirtualModel(_provider: string, _id: string): void {
		throw new Error("unregisterVirtualModel is not available on ExtensionRecorder");
	}

	/** The recorder as the `ExtensionAPI` view extension factories consume. */
	get api(): ExtensionAPI {
		return this;
	}
}
