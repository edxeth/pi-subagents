import { isDeepStrictEqual } from "node:util";
import type { CacheWarmingDecisionEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { traceSubagentLaunch } from "../launch/process/trace.ts";
import type { DelegatedCacheWarmer, DelegatedWarmRequest } from "./delegated-cache-warmer.ts";

interface SettledEvent {
	type: "agent_settled";
	aborted?: unknown;
}

function reportsAbort(event: SettledEvent) {
	return Boolean(event.aborted);
}

export function registerCacheWarmingLifecycle(
	pi: Pick<ExtensionAPI, "on">,
	warmer: DelegatedCacheWarmer,
	lifetime: AbortSignal,
	isLegacyCoordinatorStop: () => boolean,
) {
	let captured: DelegatedWarmRequest | undefined;
	let acceptingRequests = false;
	let runActive = false;
	let settledPrompt: string | undefined;
	let disposed = false;
	let context: ExtensionContext | undefined;
	let unsubscribeInput: (() => void) | undefined;
	const unsubscribeEvents: Array<() => void> = [];
	const ownDecisions = new WeakSet<CacheWarmingDecisionEvent>();
	let nativeWarmsWaits = false;
	let warmSent = false;

	function invalidate(cause?: string) {
		captured = undefined;
		warmSent = false;
		settledPrompt = undefined;
		acceptingRequests = false;
		warmer.cancel(cause);
	}

	const invalidateOn = (cause: string) => () => invalidate(cause);

	function captureSettledPrompt(ctx: ExtensionContext) {
		try {
			settledPrompt ??= ctx.getSystemPrompt();

			return true;
		} catch {
			return false;
		}
	}

	function dispose() {
		if (disposed) return;
		disposed = true;
		invalidate("disposed");
		context = undefined;
		unsubscribeInput?.();
		unsubscribeInput = undefined;

		for (const unsubscribe of unsubscribeEvents) unsubscribe();
		unsubscribeEvents.length = 0;
		lifetime.removeEventListener("abort", dispose);
	}

	unsubscribeEvents.push(
		pi.on("session_start", (_event, ctx) => {
			invalidate("session_start");
			runActive = false;
			context = ctx;
			unsubscribeInput?.();
			unsubscribeInput =
				ctx.mode === "tui"
					? ctx.ui.onTerminalInput((data) => {
							if (matchesKey(data, "escape")) invalidate("escape");
						})
					: undefined;
		}),
		pi.on("input", invalidateOn("input")),
		pi.on("before_agent_start", invalidateOn("before_agent_start")),
		pi.on("agent_start", (_event, ctx) => {
			invalidate("agent_start");
			context = ctx;
			acceptingRequests = true;
			runActive = true;
		}),
		pi.on("agent_before_settle", (event) => {
			if (event.outcome !== "completed") invalidate(`agent_before_settle:${event.outcome}`);
		}),
		pi.on("agent_settled", (event) => {
			acceptingRequests = false;
			runActive = false;

			if (reportsAbort(event)) {
				invalidate("aborted");

				return;
			}

			if (!captured || !context) return;

			if (!captureSettledPrompt(context)) {
				invalidate("uncapturable-context");

				return;
			}

			warmer.start(captured);
		}),
		pi.on("cache_warming_decision", (event) => {
			if (ownDecisions.has(event) || runActive || !captured) return undefined;

			if (!nativeWarmsWaits) {
				nativeWarmsWaits = true;
				traceSubagentLaunch("cache-warming.native-warms-waits", { warmSent });
			}

			if (warmSent) return { action: "stop" };
			invalidate("native-warms-waits");

			return undefined;
		}),
		pi.on("model_select", invalidateOn("model_select")),
		pi.on("thinking_level_select", invalidateOn("thinking_level_select")),
		pi.on("session_before_compact", invalidateOn("session_before_compact")),
		pi.on("session_compact", invalidateOn("session_compact")),
		pi.on("session_before_tree", invalidateOn("session_before_tree")),
		pi.on("session_tree", invalidateOn("session_tree")),
		pi.on("session_before_switch", invalidateOn("session_before_switch")),
		pi.on("session_before_fork", invalidateOn("session_before_fork")),
		pi.on("session_shutdown", (event) => {
			if (!event.reason && isLegacyCoordinatorStop()) return;
			dispose();
		}),
	);
	lifetime.addEventListener("abort", dispose, { once: true });

	if (lifetime.aborted) dispose();

	return {
		invalidate,
		capture(request: DelegatedWarmRequest) {
			if (disposed || nativeWarmsWaits || !acceptingRequests || !context?.model) {
				traceSubagentLaunch("cache-warming.capture-rejected", {
					disposed,
					nativeWarmsWaits,
					acceptingRequests,
					hasModel: context?.model !== undefined,
				});

				return;
			}

			const ctx = context;

			try {
				const sessionId = ctx.sessionManager.getSessionId();
				const model = structuredClone(ctx.model);

				const prefix = structuredClone(ctx.sessionManager.buildSessionProjection().messages);

				warmSent = false;
				captured = {
					...request,
					replay: (limits) => {
						warmSent = true;

						return request.replay(limits);
					},
					isCurrent: () => {
						if (
							ctx.sessionManager.getSessionId() !== sessionId ||
							!isDeepStrictEqual(ctx.model, model) ||
							(settledPrompt !== undefined && ctx.getSystemPrompt() !== settledPrompt) ||
							!request.isCurrent()
						)
							return false;

						const current = ctx.sessionManager.buildSessionProjection().messages;

						return (
							prefix.length <= current.length &&
							prefix.every((message, index) => isDeepStrictEqual(message, current[index]))
						);
					},
				};
			} catch {
				captured = undefined;
				warmer.cancel("uncapturable-context");
			}
		},
		reopen() {
			if (!disposed && runActive) acceptingRequests = true;
		},
		ownDecision(event: CacheWarmingDecisionEvent) {
			ownDecisions.add(event);

			return event;
		},
		dispose,
	};
}
