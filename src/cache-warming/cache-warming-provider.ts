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
import type { ExtensionAPI, ExtensionContext, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { isCoordinatorOnlyTurnStop } from "../child-run/coordinator-turn-stop.ts";
import { subscribeReportingWork } from "../child-run/durable-turn.ts";
import { traceSubagentLaunch } from "../trace.ts";
import { registerCacheWarmingLifecycle } from "./cache-warming-lifecycle.ts";
import { DELEGATED_WAIT_CONTINUATION_PROBABILITY, planDelegatedCacheWarm } from "./cache-warming-policy.ts";
import { encodesReadableRetention, outgoingCacheRetention, type OutgoingPayload } from "./cache-warming-retention.ts";
import {
	CALLABLE_SCHEMA,
	type CacheRuntimeHosts,
	type CacheRuntimeRequest,
	cacheWarmingMode,
	type NativeCacheCompatibility,
	loadNativeCacheSupport,
	observeCacheRuntime,
} from "./cache-warming-runtime.ts";
import {
	cacheWarmTranscript,
	createCacheWarmUsageRecorder,
	registerCacheWarmUsageRenderer,
} from "./cache-warming-usage.ts";
import { DelegatedCacheWarmer, waitedWorkCount } from "./delegated-cache-warmer.ts";

const REPLAY = Symbol("pi-subagents/delegated-cache-replay");

type HeaderCallback = NonNullable<ModelsSimpleStreamOptions["transformHeaders"]>;

const REQUIRED_EXTENSION_API_SCHEMA = Type.Object({
	getSettings: CALLABLE_SCHEMA,
	registerEntryRenderer: CALLABLE_SCHEMA,
});

const RESPONSES_LITE_HEADER = "x-openai-internal-codex-responses-lite";

interface Capture {
	readonly request: CacheRuntimeRequest;
	readonly transformHeaders: HeaderCallback;
	readonly model: Model<Api>;
	readonly context: Context;
	readonly startedAt: number;
	readonly captureId: symbol;
	readonly providerConfig: unknown;
	readonly nativeProvider: unknown;
	cacheWrittenAt: number;
	retention?: CacheRetention;
	promptTokens?: number;
	blocked: boolean;
}

export function registerDelegatedCacheWarming(
	pi: ExtensionAPI,
	lifetime: AbortSignal,
	runtimeHosts?: CacheRuntimeHosts,
) {
	if (!Value.Check(REQUIRED_EXTENSION_API_SCHEMA, pi)) return undefined;
	let ctx: ExtensionContext | undefined;
	let runner: ExtensionRunner | undefined;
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

	const mode = () => cacheWarmingMode(pi.getSettings());

	const warmer = new DelegatedCacheWarmer({ getMode: mode, isIdle: () => ctx?.isIdle() ?? false });

	const bridge = observeCacheRuntime(
		{
			request: observe,
			fail: () => fallbackToNative("Pi's request observation contract could not be preserved."),
		},
		runtimeHosts,
	);

	registerCacheWarmUsageRenderer(pi, loadedNative, () => ctx && cacheWarmTranscript(ctx, runner));

	function interceptionFailure() {
		return compatibility?.kind === "unsupported"
			? compatibility.reason
			: "Pi's request interception interfaces are unavailable or have been replaced.";
	}

	const lifecycle = registerCacheWarmingLifecycle(pi, warmer);

	function dropCaptureWithoutWork() {
		if (waitedWorkCount() > 0) return;
		last = undefined;
		lifecycle.invalidate();
	}

	const subscriptions = [
		pi.on("session_start", (_event, context) => {
			if (disposed) return;
			ctx = context;
			runner = bridge?.runner(context);
			parentPayloadCallback = undefined;
			usage = createCacheWarmUsageRecorder(pi, context);
			unsubscribeErrors?.();
			unsubscribeErrors = runner?.onError(invalidate);

			if (!bridge?.intact() || !runner) fallbackToNative(interceptionFailure());
		}),
		subscribeReportingWork(() => {
			if (ctx?.isIdle()) dropCaptureWithoutWork();
		}),
		pi.on("agent_start", () => {
			last = undefined;
		}),
		pi.on("agent_settled", dropCaptureWithoutWork),
		pi.on("session_shutdown", (event) => {
			if (isCoordinatorOnlyTurnStop(event)) return;
			dispose();
		}),
	];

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

		if (!warned && ctx?.hasUI && mode() === "streaming") {
			warned = true;
			ctx.ui.notify(
				`Delegated cache warming is disabled. ${reason} Pi's native cache warming behavior is unchanged.`,
				"warning",
			);
		}
	}

	// WARNING: this check has a side effect: a replacement that bypasses our methods sends no request here, so each use of a capture looks for one and reports it.
	function confirmCurrent(capture: Capture) {
		if (disposed || !compatible || !ctx) return false;

		if (!bridge?.intact()) {
			fallbackToNative("Pi's request interception methods were replaced.");

			return false;
		}

		const { provider } = capture.model;

		return (
			last === capture &&
			!capture.blocked &&
			ctx.modelRegistry.getRegisteredProviderConfig(provider) === capture.providerConfig &&
			ctx.modelRegistry.getRegisteredNativeProvider(provider) === capture.nativeProvider
		);
	}

	function payloadRetention(model: Model<Api>, options: ModelsSimpleStreamOptions, payload: OutgoingPayload) {
		const native = loadedNative();

		return native && outgoingCacheRetention(native.getProviderEnvValue, model, options, payload);
	}

	function publish(capture: Capture) {
		if (!confirmCurrent(capture)) return;
		const { retention, promptTokens } = capture;
		const owner = ctx;
		const hooks = runner;
		const recorder = usage;

		if (!owner || !hooks || !recorder || promptTokens === undefined || retention === undefined) return;

		lifecycle.capture({
			captureId: capture.captureId,
			startedAt: capture.startedAt,
			cacheWrittenAt: capture.cacheWrittenAt,
			plan: planDelegatedCacheWarm(
				capture.model,
				{ retention, reasoning: capture.request.options.reasoning },
				promptTokens,
			),
			isCurrent: () => confirmCurrent(capture),
			decide: async ({ warmCost, missCost }) => {
				if (!confirmCurrent(capture)) return "stop";

				const action = await hooks.emitCacheWarmingDecision(
					lifecycle.ownDecision({
						type: "cache_warming_decision",
						action: "warm",
						warmCost,
						missCost,
						continuationProbability: DELEGATED_WAIT_CONTINUATION_PROBABILITY,
					}),
				);

				if (action !== "warm" && action !== "stop") {
					fallbackToNative("Pi's warming decision contract changed.");

					return "stop";
				}

				return confirmCurrent(capture) ? action : "stop";
			},
			replay: async (signal) => {
				if (!confirmCurrent(capture)) throw new Error("Cache warming request is no longer current");
				const { apiKey: _key, headers: _headers, env: _env, ...options } = capture.request.options;

				const replayOptions = getCacheWarmingRequestOptions(
					{
						...options,
						[REPLAY]: true,
						transformHeaders: async (headers: ProviderHeaders) => {
							const transformed = await capture.transformHeaders(headers);

							if (!confirmCurrent(capture) || hasResponsesLiteHeader(transformed))
								throw new Error("Cache warming header policy changed");

							return transformed;
						},
						onPayload: async (payload: OutgoingPayload, model: Model<Api>) => {
							const transformed = await options.onPayload?.(payload, model);

							if (
								!confirmCurrent(capture) ||
								payloadRetention(model, options, transformed ?? payload) !== capture.retention
							) {
								throw new Error("Cache warming retention or hook policy changed");
							}

							return transformed;
						},
					},
					signal,
				);

				return owner.modelRegistry
					.streamSimple(capture.model, structuredClone(capture.context), replayOptions)
					.result();
			},
			recordUsage: (entry) => recorder.record(entry),
		});
	}

	function observe(request: CacheRuntimeRequest) {
		if (disposed || !compatible || !ctx || !runner || !usage || !bridge?.intact() || isOwnReplay(request))
			return undefined;

		if (request.options.sessionId !== ctx.sessionManager.getSessionId() || mode() !== "streaming") return undefined;

		if (!loadedNative()) {
			fallbackToNative(interceptionFailure());

			return undefined;
		}

		return last && isPiWarm(last, request) ? observePiWarm(last, request) : observeParentRequest(request, ctx);
	}

	function observePiWarm(capture: Capture, request: CacheRuntimeRequest) {
		const dispatchedAt = Date.now();

		return {
			options: request.options,
			complete: (message: AssistantMessage) => {
				if (!confirmCurrent(capture) || request.options.signal?.aborted || replyFailed(message)) return;
				capture.cacheWrittenAt = dispatchedAt;
				publish(capture);
			},
		};
	}

	function observeParentRequest(request: CacheRuntimeRequest, host: ExtensionContext) {
		const { options } = request;

		if (options.signal !== host.signal || host.isIdle()) return undefined;

		if (!cachesPrompt(request)) {
			invalidate();

			return undefined;
		}

		const { transformHeaders } = options;

		if (!isHeaderCallback(transformHeaders)) {
			fallbackToNative("Pi did not expose the request's header callback.");

			return undefined;
		}

		if (!usesSessionModel(request, host) || carriesOwnCredentials(options)) {
			invalidate();

			return undefined;
		}

		if (parentPayloadCallback && parentPayloadCallback.onPayload !== options.onPayload) return undefined;
		parentPayloadCallback ??= { onPayload: options.onPayload };

		const now = Date.now();

		const capture: Capture = {
			request,
			transformHeaders,
			model: structuredClone(request.model),
			context: structuredClone(request.context),
			startedAt: now,
			cacheWrittenAt: now,
			captureId: Symbol("pi-subagents/delegated-cache-capture"),
			blocked: false,
			providerConfig: host.modelRegistry.getRegisteredProviderConfig(request.model.provider),
			nativeProvider: host.modelRegistry.getRegisteredNativeProvider(request.model.provider),
		};

		last = capture;
		lifecycle.reopen();

		return {
			options: {
				...options,
				transformHeaders: async (headers: ProviderHeaders) => {
					const transformed = await transformHeaders(headers);

					if (hasResponsesLiteHeader(transformed)) capture.blocked = true;

					return transformed;
				},
				onPayload: async (payload: OutgoingPayload, model: Model<Api>) => {
					const transformed = await options.onPayload?.(payload, model);

					try {
						capture.retention = payloadRetention(model, options, transformed ?? payload);
					} catch {
						capture.blocked = true;
					}

					return transformed;
				},
			},
			complete: (message: AssistantMessage) => {
				if (replyFailed(message)) {
					capture.blocked = true;

					return;
				}

				const { input, cacheRead, cacheWrite } = message.usage;
				capture.promptTokens = input + cacheRead + cacheWrite;
				publish(capture);
			},
		};
	}

	function dispose() {
		if (disposed) return;
		disposed = true;
		lifecycle.dispose();
		usage?.close();
		bridge?.dispose();
		unsubscribeErrors?.();

		for (const unsubscribe of subscriptions) unsubscribe();
		lifetime.removeEventListener("abort", dispose);
		last = undefined;
		ctx = undefined;
	}

	return { warmer, dispose };
}

function isOwnReplay(request: CacheRuntimeRequest) {
	return !!Object.getOwnPropertyDescriptor(request.options, REPLAY)?.value;
}

function isPiWarm(capture: Capture, { runtime, context, options }: CacheRuntimeRequest) {
	const { request, transformHeaders } = capture;

	if (!options.signal || options.signal === request.options.signal) return false;
	const warm = getCacheWarmingRequestOptions(request.options, options.signal);

	return (
		runtime === request.runtime &&
		context === request.context &&
		options.transformHeaders === transformHeaders &&
		options.maxTokens === warm.maxTokens &&
		options.maxRetries === warm.maxRetries
	);
}

function replyFailed(message: AssistantMessage) {
	return message.stopReason === "error" || message.stopReason === "aborted";
}

function cachesPrompt({ model, options }: CacheRuntimeRequest) {
	return !!model.promptCache && options.cacheRetention !== "none";
}

function isHeaderCallback(
	transformHeaders: ModelsSimpleStreamOptions["transformHeaders"],
): transformHeaders is HeaderCallback {
	return Value.Check(CALLABLE_SCHEMA, transformHeaders);
}

function usesSessionModel({ model }: CacheRuntimeRequest, host: ExtensionContext) {
	return encodesReadableRetention(model.api) && model.provider === host.model?.provider && model.id === host.model.id;
}

function carriesOwnCredentials(options: ModelsSimpleStreamOptions) {
	return options.apiKey !== undefined || options.headers !== undefined || options.env !== undefined;
}

function hasResponsesLiteHeader(headers: ProviderHeaders) {
	return Object.entries(headers).some(
		([name, value]) => name.toLowerCase() === RESPONSES_LITE_HEADER && value != null && value !== "false",
	);
}
