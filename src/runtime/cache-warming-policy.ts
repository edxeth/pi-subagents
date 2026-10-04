import {
	type Api,
	type CacheRetention,
	calculateCost,
	type Model,
	type SimpleStreamOptions,
	type Usage,
} from "@earendil-works/pi-ai";
import type { NativeCachePolicy } from "./cache-warming-runtime.ts";

/**
 * Approved active-run pricing assumption for delegated waits: price a refresh
 * as if the parent will continue. It is not a guarantee of another request
 * within the cache lifetime. The planner and the `cache_warming_decision`
 * event both use this value.
 */
export const DELEGATED_WAIT_CONTINUATION_PROBABILITY = 1;
const MINIMUM_EXPECTED_SAVINGS_USD = 0.05;

/** Effective outgoing policy, resolved by the provider adapter after retention overrides. */
export interface CacheWarmRequestPolicy {
	readonly retention: CacheRetention;
	/** Lifetime metadata alone does not certify a provider's replay support. */
	readonly replay: "supported" | "unsupported";
	readonly reasoning?: SimpleStreamOptions["reasoning"];
}

/** A priced refresh plan, or a reason that no supplemental request may be sent. */
export type CacheWarmPlan =
	| {
			readonly kind: "eligible";
			readonly ttlMs: number;
			readonly intervalMs: number;
			readonly warmCost: number;
			readonly missCost: number;
			readonly expectedSavings: number;
	  }
	| {
			readonly kind: "ineligible";
			readonly reason:
				| "unsupported-replay"
				| "retention-disabled"
				| "lifetime-unavailable"
				| "economics-unavailable"
				| "insufficient-savings";
	  };

/** Reuse Pi's lifetime/replay helpers and prices with the approved delegated-wait economics. */
export function createCacheWarmPlanner(native: NativeCachePolicy) {
	return function planDelegatedCacheWarm(
		model: Model<Api>,
		request: CacheWarmRequestPolicy,
		promptTokens: number,
	): CacheWarmPlan {
		if (
			request.replay !== "supported" ||
			!native.isReplayable(model, { reasoning: request.reasoning })
		) {
			return { kind: "ineligible", reason: "unsupported-replay" };
		}
		if (request.retention === "none")
			return { kind: "ineligible", reason: "retention-disabled" };
		const ttlMs = native.getPromptCacheTtlMs(model, {
			cacheRetention: request.retention,
		});
		const intervalMs =
			ttlMs === undefined ? undefined : native.getCacheWarmingDelayMs(ttlMs);
		if (
			ttlMs === undefined ||
			intervalMs === undefined ||
			!Number.isFinite(ttlMs) ||
			!Number.isFinite(intervalMs) ||
			intervalMs <= 0
		) {
			return { kind: "ineligible", reason: "lifetime-unavailable" };
		}
		if (!Number.isFinite(promptTokens) || promptTokens <= 0) {
			return { kind: "ineligible", reason: "economics-unavailable" };
		}
		const hitCost = price(model, { cacheRead: promptTokens });
		const missPrice = price(
			model,
			model.cost.cacheWrite > 0
				? { cacheWrite: promptTokens }
				: { input: promptTokens },
		);
		const warmCost = price(model, { cacheRead: promptTokens, output: 1 });
		if (
			![hitCost, missPrice, warmCost].every(
				(cost) => Number.isFinite(cost) && cost >= 0,
			) ||
			(hitCost === 0 && missPrice === 0)
		) {
			return { kind: "ineligible", reason: "economics-unavailable" };
		}
		const missCost = Math.max(0, missPrice - hitCost);
		const expectedSavings =
			DELEGATED_WAIT_CONTINUATION_PROBABILITY * missCost - warmCost;
		if (expectedSavings < MINIMUM_EXPECTED_SAVINGS_USD) {
			return { kind: "ineligible", reason: "insufficient-savings" };
		}
		return {
			kind: "eligible",
			ttlMs,
			intervalMs,
			warmCost,
			missCost,
			expectedSavings,
		};
	};
}

function price(
	model: Model<Api>,
	tokens: Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>,
): number {
	return calculateCost(model, {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		...tokens,
	}).total;
}
