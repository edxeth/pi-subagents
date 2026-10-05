import type {
	Api,
	AssistantMessage,
	CacheRetention,
	Context,
	Model,
	ModelsSimpleStreamOptions,
	ProviderHeaders,
} from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ExtensionRunner } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { registerCacheWarmingLifecycle } from "./cache-warming-lifecycle.ts";
import { createCacheWarmPlanner, DELEGATED_WAIT_CONTINUATION_PROBABILITY } from "./cache-warming-policy.ts";
import { isProviderPayload, outgoingCacheRetention } from "./cache-warming-retention.ts";
import {
	type CacheRuntimeRequest,
	type NativeCacheSupport,
	loadNativeCacheSupport,
	observeCacheRuntime,
} from "./cache-warming-runtime.ts";
import { createCacheWarmUsageRecorder, registerCacheWarmUsageRenderer } from "./cache-warming-usage.ts";
import { DelegatedCacheWarmer, type DelegatedWarmRequest } from "./delegated-cache-warmer.ts";
import { outstandingWork } from "./outstanding-work.ts";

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
	let unsubscribeErrors: (() => void) | undefined;
	let disposed = false;
	let warned = false;
	let compatible = true;
	const compatibility = loadNativeCacheSupport();

	const native = compatibility.kind === "supported" ? compatibility.native : undefined;

	const mode = () => native?.getCacheWarmingMode(pi.getSettings()) ?? "off";

	const warmer = new DelegatedCacheWarmer({
		getMode: mode,
		isIdle: () => ctx?.isIdle() ?? false,
		work: outstandingWork,
	});

	const subscriptions: Array<() => void> = [];

	const bridge = native
		? observeCacheRuntime({
				request: observe,
				fail: () => fallbackToNative("Pi's request observation contract could not be preserved."),
			})
		: undefined;

	registerCacheWarmUsageRenderer(pi, native);

	// This runs before lifecycle's session_start callback. Native helper loading
	// happens in the factory so history renderers are ready when Pi binds the UI.
	subscriptions.push(
		pi.on("session_start", (_event, context) => {
			ctx = context;
			runner = bridge?.runner(context);

			if (disposed) return;
			planner = native ? createCacheWarmPlanner(native) : undefined;
			usage = native ? createCacheWarmUsageRecorder(pi, context) : undefined;
			unsubscribeErrors?.();
			unsubscribeErrors = runner?.onError(invalidate);

			if (!bridge?.intact() || !runner || !planner)
				fallbackToNative(
					compatibility.kind === "unsupported"
						? compatibility.reason
						: "Pi's request interception interfaces are unavailable or have been replaced.",
				);
		}),
	);

	const lifecycle = registerCacheWarmingLifecycle(pi, warmer, lifetime, isLegacyCoordinatorStop);

	const unsubscribeWork = outstandingWork.subscribeRunning(() => {
		if (ctx?.isIdle() && outstandingWork.delegatedRunningCount === 0) {
			last = undefined;
			lifecycle.invalidate();
		}
	});

	subscriptions.push(
		pi.on("agent_start", () => {
			last = undefined;
		}),
		pi.on("agent_settled", () => {
			if (outstandingWork.delegatedRunningCount === 0) {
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

		if (!warned && ctx?.hasUI && !["off", "idle"].includes(pi.getSettings().cacheWarming ?? "streaming")) {
			warned = true;
			ctx.ui.notify(
				`Delegated cache warming is disabled. ${reason} Pi's native cache warming behavior is unchanged.`,
				"warning",
			);
		}
	}

	function current(capture: Capture): boolean {
		if (compatible && !disposed && !bridge?.intact())
			fallbackToNative("Pi's request interception methods were replaced.");

		return (
			!disposed &&
			compatible &&
			last === capture &&
			!capture.blocked &&
			bridge?.intact() === true &&
			!!ctx &&
			ctx.modelRegistry.getRegisteredProviderConfig(capture.model.provider) === capture.providerConfig &&
			ctx.modelRegistry.getRegisteredNativeProvider(capture.model.provider) === capture.nativeProvider
		);
	}

	function publish(capture: Capture): void {
		if (
			!current(capture) ||
			!capture.message ||
			capture.retention === undefined ||
			!planner ||
			!runner ||
			!ctx ||
			!usage ||
			!native
		)
			return;
		const { input, cacheRead, cacheWrite } = capture.message.usage;

		const plan = planner(
			capture.model,
			{
				retention: capture.retention,
				replay: "supported",
				reasoning: capture.request.options.reasoning,
			},
			input + cacheRead + cacheWrite,
		);

		const owner = ctx;
		const hooks = runner;
		const recorder = usage;

		const request: DelegatedWarmRequest = {
			startedAt: capture.startedAt,
			cacheWrittenAt: capture.cacheWrittenAt,
			plan,
			isCurrent: () => current(capture),
			decide: async () => {
				if (plan.kind !== "eligible" || !current(capture)) return "stop";

				const action = await hooks.emitCacheWarmingDecision({
					type: "cache_warming_decision",
					action: "warm",
					warmCost: plan.warmCost,
					missCost: plan.missCost,
					continuationProbability: DELEGATED_WAIT_CONTINUATION_PROBABILITY,
				});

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

				const replayOptions = {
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
							retentionForOutgoingPayload(native, model, options, transformed ?? payload) !== capture.retention
						) {
							throw new Error("Cache warming retention or hook policy changed");
						}

						return transformed;
					},
				};

				return owner.modelRegistry
					.streamSimple(capture.model, structuredClone(capture.context), replayOptions)
					.result();
			},
			recordUsage: (entry) => recorder.record(entry),
		};

		lifecycle.capture(request);
	}

	function observe(request: CacheRuntimeRequest) {
		if (
			disposed ||
			!compatible ||
			!ctx ||
			!runner ||
			!planner ||
			!native ||
			!bridge?.intact() ||
			mode() !== "streaming" ||
			Object.getOwnPropertyDescriptor(request.options, REPLAY)?.value
		)
			return undefined;

		if (request.options.sessionId !== ctx.sessionManager.getSessionId()) return undefined;
		const previous = last;

		// Match the original native replay by context and callback identity as well
		// as its own signal and cap. A legitimate one-token parent request is not
		// excluded merely because maxTokens happens to be one.
		if (
			previous &&
			request.runtime === previous.request.runtime &&
			request.context === previous.request.context &&
			request.options.transformHeaders === previous.request.options.transformHeaders &&
			request.options.signal !== previous.request.options.signal &&
			request.options.maxTokens === 1 &&
			request.options.maxRetries === 0
		) {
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

		if (request.options.signal !== ctx.signal || ctx.isIdle()) return undefined;

		if (!request.model.promptCache || request.options.cacheRetention === "none") {
			invalidate();

			return undefined;
		}

		const transformHeaders = request.options.transformHeaders;

		if (!Value.Check(CALLABLE_SCHEMA, transformHeaders)) {
			fallbackToNative("Pi did not expose the request's header callback.");

			return undefined;
		}

		if (
			!SUPPORTED_APIS.has(request.model.api) ||
			!ctx.model ||
			request.model.provider !== ctx.model.provider ||
			request.model.id !== ctx.model.id ||
			request.options.apiKey !== undefined ||
			request.options.headers !== undefined ||
			request.options.env !== undefined
		) {
			invalidate();

			return undefined;
		}

		const capture: Capture = {
			request,
			model: structuredClone(request.model),
			context: structuredClone(request.context),
			startedAt: Date.now(),
			cacheWrittenAt: Date.now(),
			blocked: false,
			providerConfig: ctx.modelRegistry.getRegisteredProviderConfig(request.model.provider),
			nativeProvider: ctx.modelRegistry.getRegisteredNativeProvider(request.model.provider),
		};

		last = capture;
		const original = request.options;

		return {
			options: {
				...original,
				transformHeaders: async (headers: ProviderHeaders) => {
					const transformed = await transformHeaders(headers);

					if (hasResponsesLiteHeader(transformed)) capture.blocked = true;

					return transformed;
				},
				onPayload: async (payload: HookPayload, model: Model<Api>) => {
					const transformed = await original.onPayload?.(payload, model);

					try {
						capture.retention = retentionForOutgoingPayload(native, model, original, transformed ?? payload);
					} catch {
						capture.blocked = true;
					}

					return transformed;
				},
			},
			complete: (message: AssistantMessage) => {
				if (message.stopReason === "error" || message.stopReason === "aborted") {
					capture.blocked = true;

					return;
				}

				capture.message = message;
				publish(capture);
			},
		};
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

function hasResponsesLiteHeader(headers: ProviderHeaders): boolean {
	return Object.entries(headers).some(
		([name, value]) => name.toLowerCase() === RESPONSES_LITE_HEADER && value != null && value !== "false",
	);
}
