import { isDeepStrictEqual } from "node:util";
import type { CacheWarmingDecisionEvent, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import { traceSubagentLaunch } from "../launch/trace.ts";
import type { DelegatedCacheWarmer, DelegatedWarmRequest } from "./delegated-cache-warmer.ts";

/** The `agent_settled` event as this module reads it. `aborted` is optional because Pi 0.99.2's type lacks it. */
interface SettledEvent {
	type: "agent_settled";
	aborted?: unknown;
}

/**
 * An abort that bypasses the Escape hook (RPC abort, session.abort(), a rebound interrupt key)
 * skips agent_before_settle and reports itself only on agent_settled.
 */
function reportsAbort(event: SettledEvent): boolean {
	return Boolean(event.aborted);
}

/**
 * Bind cancellation and settlement without holding agent_end or starting a reasoning turn.
 * Register before the main subagent shutdown handler, which consumes the legacy stop mark.
 */
export function registerCacheWarmingLifecycle(
	pi: Pick<ExtensionAPI, "on">,
	warmer: DelegatedCacheWarmer,
	lifetime: AbortSignal,
	isLegacyCoordinatorStop: () => boolean,
) {
	let captured: DelegatedWarmRequest | undefined;
	let acceptingRequests = false;
	let runActive = false;
	/** Idle prompt observed at settlement; Pi drops run-local prompt options just before that event. */
	let settledPrompt: string | undefined;
	let disposed = false;
	let context: ExtensionContext | undefined;
	let unsubscribeInput: (() => void) | undefined;
	const unsubscribeEvents: Array<() => void> = [];
	/** The decision events this supplement emits; every other one comes from Pi's own warmer or another extension. */
	const ownDecisions = new WeakSet<CacheWarmingDecisionEvent>();
	/** Pi's own warmer decided after a run settled, so it keeps waits warm itself; set for the rest of the process. */
	let nativeWarmsWaits = false;
	/** This wait already sent a warm request, so Pi's own warm for it would be a second one. */
	let warmSent = false;

	/** The cause becomes the scheduler's queryable stop reason; callers outside Pi events may omit it. */
	function invalidate(cause?: string): void {
		captured = undefined;
		warmSent = false;
		settledPrompt = undefined;
		acceptingRequests = false;
		warmer.cancel(cause);
	}

	/** Handler for an event whose only effect is to discard the captured request. */
	const invalidateOn = (cause: string) => () => invalidate(cause);

	/** Keep the idle prompt of the first settlement; false when the context cannot produce it. */
	function captureSettledPrompt(ctx: ExtensionContext): boolean {
		try {
			// A repeated settlement keeps the first snapshot, so a prompt change in between is still seen.
			settledPrompt ??= ctx.getSystemPrompt();

			return true;
		} catch {
			return false;
		}
	}

	function dispose(): void {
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
			// A replacement session starts idle; the old session's run-end event never arrives.
			runActive = false;
			context = ctx;
			unsubscribeInput?.();
			unsubscribeInput =
				ctx.mode === "tui"
					? ctx.ui.onTerminalInput((data) => {
							if (matchesKey(data, "escape")) invalidate("escape");
							// Observe Escape, but let Pi retain its normal interrupt/editor behavior.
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
			// Pi 1.5.2 stops its own warmer when a run settles under "streaming". A decision after settlement, while
			// this supplement holds a wait, means Pi now warms waits itself. Exactly one of the two may warm a wait:
			// before this wait sent a warm, the wait is cancelled and Pi warms; after, Pi's warm is vetoed for it.
			if (ownDecisions.has(event) || runActive || !captured) return undefined;

			// Nothing for the user to do: waits stay warm, now by Pi. Only the trace records the hand-over.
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
			// Older Pi versions used an unreasoned shutdown event for a yielded
			// coordinator turn. The main extension owns consuming that stop mark.
			if (!event.reason && isLegacyCoordinatorStop()) return;
			dispose();
		}),
	);
	lifetime.addEventListener("abort", dispose, { once: true });

	if (lifetime.aborted) dispose();

	return {
		/** Discard a request after a provider or hook failure without changing Pi's run. */
		invalidate,
		/** Accept only a provider-adapter-validated real request during this parent run. */
		capture(request: DelegatedWarmRequest): void {
			if (disposed || nativeWarmsWaits || !acceptingRequests || !context?.model) {
				// Content-free: only lifecycle flags, so a silent missed capture is diagnosable.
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
					// Marked before the request leaves, in the same turn as the decision that admitted it.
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

						// Projection reconstructs custom roster messages even at an empty
						// turn boundary. Content, not object identity, defines this prefix.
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
		/** A fresh validated request inside a still-active run may be captured even after in-run input invalidated an older one. */
		reopen(): void {
			if (!disposed && runActive) acceptingRequests = true;
		},
		/** Mark a decision event as this supplement's own before it is emitted, so it is not taken for Pi's. */
		ownDecision(event: CacheWarmingDecisionEvent): CacheWarmingDecisionEvent {
			ownDecisions.add(event);

			return event;
		},
		/** Remove all lifecycle/input listeners and abort any supplemental request. */
		dispose,
	};
}
