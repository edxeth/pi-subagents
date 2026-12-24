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
	type CacheRuntimeHosts,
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
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import { cacheWarmingWork } from "./cache-warming-work.ts";

const REPLAY = Symbol("pi-subagents/delegated-cache-replay");

type HookPayload = Parameters<NonNullable<ModelsSimpleStreamOptions["onPayload"]>>[0];

function retentionForOutgoingPayload(
	native: NativeCacheSupport,
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	outgoing: HookPayload,
) {
	return outgoingCacheRetention(
		native.getProviderEnvValue,
		model,
		options,
		isProviderPayload(outgoing) ? outgoing : undefined,
	);
}

const CALLABLE_SCHEMA = Type.Function([], Type.Unknown());

const REQUIRED_EXTENSION_API_SCHEMA = Type.Object({
	getSettings: CALLABLE_SCHEMA,
	registerEntryRenderer: CALLABLE_SCHEMA,
});

const RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";

const SUPPORTED_APIS = new Set(["anthropic-messages", "openai-responses", "openai-completions"]);

interface Capture {
	request: CacheRuntimeRequest;
	model: Model<Api>;
	context: Context;
	startedAt: number;
	cacheWrittenAt: number;
	captureId: symbol;
	retention?: CacheRetention;
	message?: AssistantMessage;
	blocked: boolean;
	providerConfig: unknown;
	nativeProvider: unknown;
}

export function registerDelegatedCacheWarming(
	pi: ExtensionAPI,
	lifetime: AbortSignal,
	isLegacyCoordinatorStop: () => boolean,
	readSettings: () => ReturnType<ExtensionAPI["getSettings"]> = () => pi.getSettings(),
	runtimeHosts?: CacheRuntimeHosts,
) {
	if (!Value.Check(REQUIRED_EXTENSION_API_SCHEMA, pi)) return undefined;
	let ctx: ExtensionContext | undefined;
	let runner: ExtensionRunner | undefined;
	let planner: ReturnType<typeof createCacheWarmPlanner> | undefined;
	let usage: ReturnType<typeof createCacheWarmUsageRecorder> | undefined;
	let last: Capture | undefined;
	let parentPayloadCallback: { readonly onPayload: ModelsSimpleStreamOptions["onPayload"] } | undefined;
	let unsubscribeErrors: (() => void) | undefined;
	let disposed = false;
	let warned = false;
	let compatible = true;
	let compatibility: NativeCacheCompatibility | undefined;

	function loadedNative() {
		compatibility ??= loadNativeCacheSupport();

		return compatibility.kind === "supported" ? compatibility.native : undefined;
	}

	const mode = () => loadedNative()?.getCacheWarmingMode(readSettings()) ?? "off";

	const configuredMode = () => SettingsManager.inMemory(readSettings()).getCacheWarmingMode();

	const warmer = new DelegatedCacheWarmer({
		getMode: mode,
		isIdle: () => ctx?.isIdle() ?? false,
		work: cacheWarmingWork,
	});

	const subscriptions: Array<() => void> = [];

	const bridge = observeCacheRuntime(
		{
			request: observe,
			fail: () => fallbackToNative("Pi's request observation contract could not be preserved."),
		},
		runtimeHosts,
	);

	registerCacheWarmUsageRenderer(pi, loadedNative, () => ctx && cacheWarmTranscript(ctx, runner));

	function bindSession(context: ExtensionContext) {
		ctx = context;

		return bridge?.runner(context);
	}

	function armSession(context: ExtensionContext) {
		parentPayloadCallback = undefined;
		usage = createCacheWarmUsageRecorder(pi, context);
		unsubscribeErrors?.();
		unsubscribeErrors = runner?.onError(invalidate);
	}

	function sessionFallbackReason() {
		return compatibility?.kind === "unsupported"
			? compatibility.reason
			: "Pi's request interception interfaces are unavailable or have been replaced.";
	}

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

	function invalidate() {
		if (last) last.blocked = true;
		lifecycle.invalidate();
	}

	function fallbackToNative(reason: string) {
		compatible = false;
		invalidate();
		bridge?.dispose();
		traceSubagentLaunch("cache-warming.fallback-to-native", { reason });

		if (!warned && ctx?.hasUI && configuredMode() === "streaming") {
			warned = true;
			ctx.ui.notify(
				`Delegated cache warming is disabled. ${reason} Pi's native cache warming behavior is unchanged.`,
				"warning",
			);
		}
	}

	function bridgeReplaced() {
		return compatible && !disposed && !bridge?.intact();
	}

	function live(capture: Capture) {
		return !disposed && compatible && last === capture && !capture.blocked && bridge?.intact() === true && !!ctx;
	}

	function registrationUnchanged(capture: Capture) {
		return (
			ctx?.modelRegistry.getRegisteredProviderConfig(capture.model.provider) === capture.providerConfig &&
			ctx?.modelRegistry.getRegisteredNativeProvider(capture.model.provider) === capture.nativeProvider
		);
	}

	function current(capture: Capture) {
		if (bridgeReplaced()) fallbackToNative("Pi's request interception methods were replaced.");

		return live(capture) && registrationUnchanged(capture);
	}

	function warmAdapters() {
		const native = loadedNative();

		if (!runner || !ctx || !usage || !native) return undefined;
		planner ??= createCacheWarmPlanner(native);

		return { planner, runner, ctx, usage, native };
	}

	function publish(capture: Capture) {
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

	function adapterUnavailable() {
		return !ctx || !runner || !usage || !bridge?.intact();
	}

	function observeUnavailable(request: CacheRuntimeRequest) {
		return disposed || !compatible || adapterUnavailable() || isOwnReplay(request);
	}

	function observe(request: CacheRuntimeRequest) {
		if (observeUnavailable(request)) return undefined;

		const host = ctx;

		if (!host || request.options.sessionId !== host.sessionManager.getSessionId()) return undefined;

		if (configuredMode() !== "streaming") return undefined;

		const warmNative = loadedNative();

		if (!warmNative) {
			fallbackToNative(sessionFallbackReason());

			return undefined;
		}

		if (mode() !== "streaming") return undefined;

		const previous = last;

		if (previous && isOneTokenReplay(previous, request)) return replayObservation(previous, request);

		return captureObservationOr(request, host, warmNative);
	}

	function isOneTokenReplay(previous: Capture, request: CacheRuntimeRequest) {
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

	function modelContextChanged(request: CacheRuntimeRequest) {
		return !ctx?.model || request.model.provider !== ctx.model.provider || request.model.id !== ctx.model.id;
	}

	function sessionModelAllowed(request: CacheRuntimeRequest) {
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

	function completeCapture(capture: Capture, message: AssistantMessage) {
		if (message.stopReason === "error" || message.stopReason === "aborted") {
			capture.blocked = true;

			return;
		}

		capture.message = message;
		publish(capture);
	}

	function dispose() {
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

function isOwnReplay(request: CacheRuntimeRequest) {
	return !!Object.getOwnPropertyDescriptor(request.options, REPLAY)?.value;
}

function retentionAllowed(request: CacheRuntimeRequest) {
	return !!request.model.promptCache && request.options.cacheRetention !== "none";
}

function headerCallbackAllowed(
	transformHeaders: unknown,
): transformHeaders is NonNullable<ModelsSimpleStreamOptions["transformHeaders"]> {
	return Value.Check(CALLABLE_SCHEMA, transformHeaders);
}

function supportedSessionModel(request: CacheRuntimeRequest) {
	return SUPPORTED_APIS.has(request.model.api);
}

function carriesOwnCredentials(options: ModelsSimpleStreamOptions) {
	return options.apiKey !== undefined || options.headers !== undefined || options.env !== undefined;
}

function hasResponsesLiteHeader(headers: ProviderHeaders) {
	return Object.entries(headers).some(
		([name, value]) => name.toLowerCase() === RESPONSES_LITE_HEADER && value != null && value !== "false",
	);
}
