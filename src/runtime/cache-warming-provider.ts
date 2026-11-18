import {
	type Api,
	type AssistantMessage,
	type CacheRetention,
	type Context,
	getCacheWarmingRequestOptions,
	type Model,
	type ModelsSimpleStreamOptions,
	type ProviderHeaders,
} from "@earendil-works/pi-ai";
import {
	type ExtensionAPI,
	type ExtensionContext,
	type ExtensionRunner,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { registerCacheWarmingLifecycle } from "./cache-warming-lifecycle.ts";
import { createCacheWarmPlanner, DELEGATED_WAIT_CONTINUATION_PROBABILITY } from "./cache-warming-policy.ts";
import { isProviderPayload, outgoingCacheRetention } from "./cache-warming-retention.ts";
import {
	type CacheRuntimeRequest,
	type NativeCacheCompatibility,
	type NativeCacheSupport,
	loadNativeCacheSupport,
	observeCacheRuntime,
} from "./cache-warming-runtime.ts";
import {
	cacheWarmTranscript,
	createCacheWarmUsageRecorder,
	registerCacheWarmUsageRenderer,
} from "./cache-warming-usage.ts";
import { DelegatedCacheWarmer, type DelegatedWarmRequest } from "./delegated-cache-warmer.ts";
import { traceSubagentLaunch } from "../launch/trace.ts";
import { cacheWarmingWork } from "./cache-warming-work.ts";

const REPLAY = Symbol("pi-subagents/delegated-cache-replay");

type HookPayload = Parameters<NonNullable<ModelsSimpleStreamOptions["onPayload"]>>[0];

/**
 * Migration-added narrowing at the hook boundary: only a provider-shaped
 * payload reaches the retention probe; any other hook payload shape keeps
 * the undefined slot. May throw when the native env reader rejects the
 * payload; callers own the failure policy (observe marks the capture
 * blocked, replay rethrows).
 */
function retentionForOutgoingPayload(
	native: NativeCacheSupport,
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	outgoing: HookPayload,
): CacheRetention | undefined {
	return outgoingCacheRetention(
		native.getProviderEnvValue,
		model,
		options,
		isProviderPayload(outgoing) ? outgoing : undefined,
	);
}

/** Older Pi and minimal extension hosts may lack these members; callability is all this adapter needs. */
const CALLABLE_SCHEMA = Type.Function([], Type.Unknown());

const REQUIRED_EXTENSION_API_SCHEMA = Type.Object({
	getSettings: CALLABLE_SCHEMA,
	registerEntryRenderer: CALLABLE_SCHEMA,
});

// This route cannot honor the output cap. Its owning extension also vetoes
// warming, but a later extension's override must not accidentally permit it.
const RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";

const SUPPORTED_APIS = new Set(["anthropic-messages", "openai-responses", "openai-completions"]);

interface Capture {
	request: CacheRuntimeRequest;
	model: Model<Api>;
	context: Context;
	startedAt: number;
	cacheWrittenAt: number;
	/** Producer-minted identity of this capture; stable across republish and re-arm. */
	captureId: symbol;
	retention?: CacheRetention;
	message?: AssistantMessage;
	blocked: boolean;
	providerConfig: unknown;
	nativeProvider: unknown;
}

/**
 * Supplement settled streaming-mode waits using Pi's real request callbacks.
 * The compatibility adapter is deliberately separate from lifecycle and policy:
 * replacing it with a future public request hook must not change either policy.
 */
export function registerDelegatedCacheWarming(
	pi: ExtensionAPI,
	lifetime: AbortSignal,
	isLegacyCoordinatorStop: () => boolean,
) {
	// Older Pi and minimal extension hosts do not expose the required contracts.
	if (!Value.Check(REQUIRED_EXTENSION_API_SCHEMA, pi)) return undefined;
	let ctx: ExtensionContext | undefined;
	let runner: ExtensionRunner | undefined;
	let planner: ReturnType<typeof createCacheWarmPlanner> | undefined;
	let usage: ReturnType<typeof createCacheWarmUsageRecorder> | undefined;
	let last: Capture | undefined;
	/**
	 * Identity of the session's parent-request payload callback, learned from its first capture. Pi gives every
	 * agent-loop request the same callback, while an extension that reuses the session's id, signal and model
	 * for auxiliary work brings its own, so a different callback is never parent work.
	 */
	let parentPayloadCallback: { readonly onPayload: ModelsSimpleStreamOptions["onPayload"] } | undefined;
	let unsubscribeErrors: (() => void) | undefined;
	let disposed = false;
	let warned = false;
	let compatible = true;
	let compatibility: NativeCacheCompatibility | undefined;

	// Pi's native helper files import their own copies of pi-ai and pi-tui,
	// which takes hundreds of milliseconds. Load them on first use (a parent
	// request or a persisted usage entry) instead of on every Pi startup.
	function loadedNative(): NativeCacheSupport | undefined {
		compatibility ??= loadNativeCacheSupport();

		return compatibility.kind === "supported" ? compatibility.native : undefined;
	}

	const mode = () => loadedNative()?.getCacheWarmingMode(pi.getSettings()) ?? "off";

	/** The mode Pi itself runs in, read without loading the native helpers; unset settings use Pi's own default. */
	const configuredMode = () => SettingsManager.inMemory(pi.getSettings()).getCacheWarmingMode();

	const warmer = new DelegatedCacheWarmer({
		getMode: mode,
		isIdle: () => ctx?.isIdle() ?? false,
		work: cacheWarmingWork,
	});

	const subscriptions: Array<() => void> = [];

	const bridge = observeCacheRuntime({
		request: observe,
		fail: () => fallbackToNative("Pi's request observation contract could not be preserved."),
	});

	registerCacheWarmUsageRenderer(pi, loadedNative, () => ctx && cacheWarmTranscript(ctx, runner));

	function bindSession(context: ExtensionContext): ExtensionRunner | undefined {
		ctx = context;

		return bridge?.runner(context);
	}

	function armSession(context: ExtensionContext): void {
		parentPayloadCallback = undefined;
		usage = createCacheWarmUsageRecorder(pi, context);
		unsubscribeErrors?.();
		unsubscribeErrors = runner?.onError(invalidate);
	}

	function sessionFallbackReason(): string {
		return compatibility?.kind === "unsupported"
			? compatibility.reason
			: "Pi's request interception interfaces are unavailable or have been replaced.";
	}

	// This runs before lifecycle's session_start callback. Native helper
	// compatibility is checked when the first parent request is observed.
	subscriptions.push(
		pi.on("session_start", (_event, context) => {
			runner = bindSession(context);

			if (disposed) return;
			armSession(context);

			if (!bridge?.intact() || !runner) fallbackToNative(sessionFallbackReason());
		}),
	);

	const lifecycle = registerCacheWarmingLifecycle(pi, warmer, lifetime, isLegacyCoordinatorStop);

	const unsubscribeWork = cacheWarmingWork.subscribeRunning(() => {
		if (ctx?.isIdle() && cacheWarmingWork.delegatedRunningCount === 0) {
			last = undefined;
			lifecycle.invalidate();
		}
	});

	subscriptions.push(
		pi.on("agent_start", () => {
			last = undefined;
		}),
		pi.on("agent_settled", () => {
			if (cacheWarmingWork.delegatedRunningCount === 0) {
				last = undefined;
				lifecycle.invalidate();
			}
		}),
		pi.on("session_shutdown", (event) => {
			if (!event.reason && isLegacyCoordinatorStop()) return;
			dispose();
		}),
	);
	lifetime.addEventListener("abort", dispose, { once: true });

	if (lifetime.aborted) dispose();

	function invalidate(): void {
		if (last) last.blocked = true;
		lifecycle.invalidate();
	}

	function fallbackToNative(reason: string): void {
		compatible = false;
		invalidate();
		bridge?.dispose();
		traceSubagentLaunch("cache-warming.fallback-to-native", { reason });

		// Only streaming mode has a delegated supplement to disable; Pi's default since 1.5.1 is "idle".
		if (!warned && ctx?.hasUI && configuredMode() === "streaming") {
			warned = true;
			ctx.ui.notify(
				`Delegated cache warming is disabled. ${reason} Pi's native cache warming behavior is unchanged.`,
				"warning",
			);
		}
	}

	function bridgeReplaced(): boolean {
		return compatible && !disposed && !bridge?.intact();
	}

	function live(capture: Capture): boolean {
		return !disposed && compatible && last === capture && !capture.blocked && bridge?.intact() === true && !!ctx;
	}

	function registrationUnchanged(capture: Capture): boolean {
		return (
			ctx?.modelRegistry.getRegisteredProviderConfig(capture.model.provider) === capture.providerConfig &&
			ctx?.modelRegistry.getRegisteredNativeProvider(capture.model.provider) === capture.nativeProvider
		);
	}

	function current(capture: Capture): boolean {
		if (bridgeReplaced()) fallbackToNative("Pi's request interception methods were replaced.");

		return live(capture) && registrationUnchanged(capture);
	}

	/** The session-bound collaborators a publish needs; any missing one keeps the capture unpublished. */
	function warmAdapters() {
		const native = loadedNative();

		if (!runner || !ctx || !usage || !native) return undefined;
		// The planner is stateless, so one instance serves every session.
		planner ??= createCacheWarmPlanner(native);

		return { planner, runner, ctx, usage, native };
	}

	function publish(capture: Capture): void {
		if (!current(capture)) return;

		const adapters = warmAdapters();

		if (!adapters || !capture.message || capture.retention === undefined) return;

		const { input, cacheRead, cacheWrite } = capture.message.usage;

		const plan = adapters.planner(
			capture.model,
			{
				retention: capture.retention,
				replay: "supported",
				reasoning: capture.request.options.reasoning,
			},
			input + cacheRead + cacheWrite,
		);

		const { ctx: owner, runner: hooks, usage: recorder, native: warmNative } = adapters;

		const request: DelegatedWarmRequest = {
			captureId: capture.captureId,
			startedAt: capture.startedAt,
			cacheWrittenAt: capture.cacheWrittenAt,
			plan,
			isCurrent: () => current(capture),
			decide: async () => {
				if (plan.kind !== "eligible" || !current(capture)) return "stop";

				const action = await hooks.emitCacheWarmingDecision(
					lifecycle.ownDecision({
						type: "cache_warming_decision",
						action: "warm",
						warmCost: plan.warmCost,
						missCost: plan.missCost,
						continuationProbability: DELEGATED_WAIT_CONTINUATION_PROBABILITY,
					}),
				);

				if (action !== "warm" && action !== "stop") {
					fallbackToNative("Pi's warming decision contract changed.");

					return "stop";
				}

				return current(capture) ? action : "stop";
			},
			replay: async (limits) => {
				const { apiKey: _key, headers: _headers, env: _env, signal: _signal, ...options } = capture.request.options;

				const transformHeaders = options.transformHeaders;

				if (!transformHeaders || !current(capture)) throw new Error("Cache warming request is no longer current");

				// Pi's refresh options: a one-token cap, no retries, and no continuation of the session's provider
				// thread (Anthropic message threads), so the replay cannot replace the real conversation's thread.
				const replayOptions = getCacheWarmingRequestOptions(
					{
						...options,
						...limits,
						[REPLAY]: true,
						transformHeaders: async (headers: ProviderHeaders) => {
							const transformed = await transformHeaders(headers);

							if (!current(capture) || hasResponsesLiteHeader(transformed))
								throw new Error("Cache warming header policy changed");

							return transformed;
						},
						onPayload: async (payload: HookPayload, model: Model<Api>) => {
							const transformed = await options.onPayload?.(payload, model);

							if (
								!current(capture) ||
								retentionForOutgoingPayload(warmNative, model, options, transformed ?? payload) !== capture.retention
							) {
								throw new Error("Cache warming retention or hook policy changed");
							}

							return transformed;
						},
					},
					limits.signal,
				);

				return owner.modelRegistry
					.streamSimple(capture.model, structuredClone(capture.context), replayOptions)
					.result();
			},
			recordUsage: (entry) => recorder.record(entry),
		};

		lifecycle.capture(request);
	}

	/** The request-session-bound collaborators a capture depends on, checked before any request work. */
	function adapterUnavailable(): boolean {
		return !ctx || !runner || !usage || !bridge?.intact();
	}

	function observeUnavailable(request: CacheRuntimeRequest): boolean {
		return disposed || !compatible || adapterUnavailable() || isOwnReplay(request);
	}

	function observe(request: CacheRuntimeRequest) {
		if (observeUnavailable(request)) return undefined;

		// The unavailable guard above proved the context is present for this synchronous section.
		const host = ctx;

		// Requests from other sessions, and every request outside streaming mode, never load the native helpers.
		if (!host || request.options.sessionId !== host.sessionManager.getSessionId()) return undefined;

		if (configuredMode() !== "streaming") return undefined;

		const warmNative = loadedNative();

		if (!warmNative) {
			fallbackToNative(sessionFallbackReason());

			return undefined;
		}

		if (mode() !== "streaming") return undefined;

		const previous = last;

		// Match the original native replay by context and callback identity as well
		// as its own signal and cap. A legitimate one-token parent request is not
		// excluded merely because maxTokens happens to be one.
		if (previous && isOneTokenReplay(previous, request)) return replayObservation(previous, request);

		return captureObservationOr(request, host, warmNative);
	}

	function isOneTokenReplay(previous: Capture, request: CacheRuntimeRequest): boolean {
		return (
			request.runtime === previous.request.runtime &&
			request.context === previous.request.context &&
			request.options.transformHeaders === previous.request.options.transformHeaders &&
			request.options.signal !== previous.request.options.signal &&
			request.options.maxTokens === 1 &&
			request.options.maxRetries === 0
		);
	}

	function replayObservation(previous: Capture, request: CacheRuntimeRequest) {
		const dispatchedAt = Date.now();

		return {
			options: request.options,
			complete: (message: AssistantMessage) => {
				if (
					!current(previous) ||
					request.options.signal?.aborted ||
					message.stopReason === "error" ||
					message.stopReason === "aborted"
				)
					return;
				previous.cacheWrittenAt = dispatchedAt;
				publish(previous);
			},
		};
	}

	function modelContextChanged(request: CacheRuntimeRequest): boolean {
		return !ctx?.model || request.model.provider !== ctx.model.provider || request.model.id !== ctx.model.id;
	}

	function sessionModelAllowed(request: CacheRuntimeRequest): boolean {
		return supportedSessionModel(request) && !modelContextChanged(request);
	}

	function captureObservationOr(request: CacheRuntimeRequest, host: ExtensionContext, warmNative: NativeCacheSupport) {
		if (request.options.signal !== host.signal || host.isIdle()) return undefined;

		if (!retentionAllowed(request)) {
			invalidate();

			return undefined;
		}

		const transformHeaders = request.options.transformHeaders;

		if (!headerCallbackAllowed(transformHeaders)) {
			fallbackToNative("Pi did not expose the request's header callback.");

			return undefined;
		}

		if (!sessionModelAllowed(request) || carriesOwnCredentials(request.options)) {
			invalidate();

			return undefined;
		}

		// Same session, signal and model do not prove parent origin; ignore auxiliary requests without
		// invalidating the parent. Requests that fail the gates above still invalidate, as before.
		if (parentPayloadCallback && parentPayloadCallback.onPayload !== request.options.onPayload) return undefined;

		return createCapture(request, transformHeaders, host, warmNative);
	}

	function createCapture(
		request: CacheRuntimeRequest,
		transformHeaders: NonNullable<ModelsSimpleStreamOptions["transformHeaders"]>,
		host: ExtensionContext,
		warmNative: NativeCacheSupport,
	) {
		const capture: Capture = {
			request,
			model: structuredClone(request.model),
			context: structuredClone(request.context),
			startedAt: Date.now(),
			cacheWrittenAt: Date.now(),
			captureId: Symbol("pi-subagents/delegated-cache-capture"),
			blocked: false,
			providerConfig: host.modelRegistry.getRegisteredProviderConfig(request.model.provider),
			nativeProvider: host.modelRegistry.getRegisteredNativeProvider(request.model.provider),
		};

		last = capture;
		parentPayloadCallback ??= { onPayload: request.options.onPayload };
		lifecycle.reopen();
		const original = request.options;

		return captureObservation(capture, original, transformHeaders, warmNative);
	}

	function captureObservation(
		capture: Capture,
		original: ModelsSimpleStreamOptions,
		transformHeaders: NonNullable<ModelsSimpleStreamOptions["transformHeaders"]>,
		warmNative: NativeCacheSupport,
	) {
		return {
			options: {
				...original,
				transformHeaders: async (headers: ProviderHeaders) =>
					captureTransformHeaders(capture, transformHeaders, headers),
				onPayload: async (payload: HookPayload, model: Model<Api>) =>
					captureOnPayload(capture, original, warmNative, payload, model),
			},
			complete: (message: AssistantMessage) => completeCapture(capture, message),
		};
	}

	async function captureTransformHeaders(
		capture: Capture,
		transformHeaders: NonNullable<ModelsSimpleStreamOptions["transformHeaders"]>,
		headers: ProviderHeaders,
	) {
		const transformed = await transformHeaders(headers);

		if (hasResponsesLiteHeader(transformed)) capture.blocked = true;

		return transformed;
	}

	async function captureOnPayload(
		capture: Capture,
		original: ModelsSimpleStreamOptions,
		warmNative: NativeCacheSupport,
		payload: HookPayload,
		model: Model<Api>,
	) {
		const transformed = await original.onPayload?.(payload, model);

		try {
			capture.retention = retentionForOutgoingPayload(warmNative, model, original, transformed ?? payload);
		} catch {
			capture.blocked = true;
		}

		return transformed;
	}

	function completeCapture(capture: Capture, message: AssistantMessage): void {
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			capture.blocked = true;

			return;
		}

		capture.message = message;
		publish(capture);
	}

	function dispose(): void {
		if (disposed) return;
		disposed = true;
		lifecycle.dispose();
		usage?.close();
		bridge?.dispose();
		unsubscribeWork();
		unsubscribeErrors?.();

		for (const unsubscribe of subscriptions) unsubscribe();
		subscriptions.length = 0;
		lifetime.removeEventListener("abort", dispose);
		last = undefined;
		ctx = undefined;
	}

	return { warmer, dispose };
}

/** A capture's own supplemental replay requests are never re-observed. */
function isOwnReplay(request: CacheRuntimeRequest): boolean {
	return !!Object.getOwnPropertyDescriptor(request.options, REPLAY)?.value;
}

function retentionAllowed(request: CacheRuntimeRequest): boolean {
	return !!request.model.promptCache && request.options.cacheRetention !== "none";
}

function headerCallbackAllowed(
	transformHeaders: unknown,
): transformHeaders is NonNullable<ModelsSimpleStreamOptions["transformHeaders"]> {
	return Value.Check(CALLABLE_SCHEMA, transformHeaders);
}

function supportedSessionModel(request: CacheRuntimeRequest): boolean {
	return SUPPORTED_APIS.has(request.model.api);
}

function carriesOwnCredentials(options: ModelsSimpleStreamOptions): boolean {
	return options.apiKey !== undefined || options.headers !== undefined || options.env !== undefined;
}

function hasResponsesLiteHeader(headers: ProviderHeaders): boolean {
	return Object.entries(headers).some(
		([name, value]) => name.toLowerCase() === RESPONSES_LITE_HEADER && value != null && value !== "false",
	);
}
