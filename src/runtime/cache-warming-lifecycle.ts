import { isDeepStrictEqual } from "node:util";
import type {
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { matchesKey } from "@earendil-works/pi-tui";
import type {
	DelegatedCacheWarmer,
	DelegatedWarmRequest,
} from "./delegated-cache-warmer.ts";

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
	let disposed = false;
	let context: ExtensionContext | undefined;
	let unsubscribeInput: (() => void) | undefined;
	const unsubscribeEvents: Array<() => void> = [];

	function invalidate(): void {
		captured = undefined;
		acceptingRequests = false;
		warmer.cancel();
	}

	function dispose(): void {
		if (disposed) return;
		disposed = true;
		invalidate();
		context = undefined;
		unsubscribeInput?.();
		unsubscribeInput = undefined;
		for (const unsubscribe of unsubscribeEvents) unsubscribe();
		unsubscribeEvents.length = 0;
		lifetime.removeEventListener("abort", dispose);
	}

	unsubscribeEvents.push(
		pi.on("session_start", (_event, ctx) => {
			invalidate();
			context = ctx;
			unsubscribeInput?.();
			unsubscribeInput =
				ctx.mode === "tui"
					? ctx.ui.onTerminalInput((data) => {
							if (matchesKey(data, "escape")) invalidate();
							// Observe Escape, but let Pi retain its normal interrupt/editor behavior.
						})
					: undefined;
		}),
		pi.on("input", invalidate),
		pi.on("before_agent_start", invalidate),
		pi.on("agent_start", (_event, ctx) => {
			invalidate();
			context = ctx;
			acceptingRequests = true;
		}),
		pi.on("agent_before_settle", (event) => {
			if (event.outcome !== "completed") invalidate();
		}),
		pi.on("agent_settled", () => {
			acceptingRequests = false;
			if (captured) warmer.start(captured);
		}),
		pi.on("model_select", invalidate),
		pi.on("thinking_level_select", invalidate),
		pi.on("session_before_compact", invalidate),
		pi.on("session_compact", invalidate),
		pi.on("session_before_tree", invalidate),
		pi.on("session_tree", invalidate),
		pi.on("session_before_switch", invalidate),
		pi.on("session_before_fork", invalidate),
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
			if (disposed || !acceptingRequests || !context?.model) return;
			const ctx = context;
			try {
				const sessionId = ctx.sessionManager.getSessionId();
				const model = structuredClone(ctx.model);
				const systemPrompt = ctx.getSystemPrompt();
				const prefix = structuredClone(
					ctx.sessionManager.buildSessionProjection().messages,
				);
				captured = {
					...request,
					isCurrent: () => {
						if (
							ctx.sessionManager.getSessionId() !== sessionId ||
							!isDeepStrictEqual(ctx.model, model) ||
							ctx.getSystemPrompt() !== systemPrompt ||
							!request.isCurrent()
						)
							return false;
						const current =
							ctx.sessionManager.buildSessionProjection().messages;
						// Projection reconstructs custom roster messages even at an empty
						// turn boundary. Content, not object identity, defines this prefix.
						return (
							prefix.length <= current.length &&
							prefix.every((message, index) =>
								isDeepStrictEqual(message, current[index]),
							)
						);
					},
				};
			} catch {
				captured = undefined;
				warmer.cancel("uncapturable-context");
			}
		},
		/** Remove all lifecycle/input listeners and abort any supplemental request. */
		dispose,
	};
}
