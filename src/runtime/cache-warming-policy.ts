import {
	type Api,
	CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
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

/** Pi's own warming threshold: a refresh must be expected to save at least this many dollars. */
const MINIMUM_EXPECTED_SAVINGS_USD = CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS;

/** Effective outgoing policy, resolved by the provider adapter after retention overrides. */
interface CacheWarmRequestPolicy {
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

type IneligibleReason = Extract<CacheWarmPlan, { kind: "ineligible" }>["reason"];

function ineligible(reason: IneligibleReason): CacheWarmPlan {
	return { kind: "ineligible", reason };
}

/** Lifetime metadata alone does not certify replay; the adapter declares support separately. */
function replaySupported(native: NativeCachePolicy, model: Model<Api>, request: CacheWarmRequestPolicy): boolean {
	return request.replay === "supported" && native.isReplayable(model, { reasoning: request.reasoning });
}

/** The cache window and its derived warming delay must be finite and schedulable. */
function cacheLifetime(
	native: NativeCachePolicy,
	model: Model<Api>,
	request: CacheWarmRequestPolicy,
): { valid: true; ttlMs: number; intervalMs: number } | { valid: false } {
	const ttlMs = native.getPromptCacheTtlMs(model, {
		cacheRetention: request.retention,
	});

	const intervalMs = ttlMs === undefined ? undefined : native.getCacheWarmingDelayMs(ttlMs);

	if (
		ttlMs === undefined ||
		intervalMs === undefined ||
		!Number.isFinite(ttlMs) ||
		!Number.isFinite(intervalMs) ||
		intervalMs <= 0
	) {
		return { valid: false };
	}

	return { valid: true, ttlMs, intervalMs };
}

/** All three prices must be real numbers, and pricing must not be degenerate. */
function costsArePriced(hitCost: number, missPrice: number, warmCost: number): boolean {
	const finiteCosts = [hitCost, missPrice, warmCost].every((cost) => Number.isFinite(cost) && cost >= 0);
	const degenerateZeroPricing = hitCost === 0 && missPrice === 0;

	return finiteCosts && !degenerateZeroPricing;
}

function warmEconomics(model: Model<Api>, promptTokens: number) {
	const hitCost = price(model, { cacheRead: promptTokens });

	const missPrice = price(model, model.cost.cacheWrite > 0 ? { cacheWrite: promptTokens } : { input: promptTokens });

	const warmCost = price(model, { cacheRead: promptTokens, output: 1 });

	return { hitCost, missPrice, warmCost, priced: costsArePriced(hitCost, missPrice, warmCost) };
}

/** Reuse Pi's lifetime/replay helpers and prices with the approved delegated-wait economics. */
export function createCacheWarmPlanner(native: NativeCachePolicy) {
	return function planDelegatedCacheWarm(
		model: Model<Api>,
		request: CacheWarmRequestPolicy,
		promptTokens: number,
	): CacheWarmPlan {
		if (!replaySupported(native, model, request)) return ineligible("unsupported-replay");

		if (request.retention === "none") return ineligible("retention-disabled");

		const lifetime = cacheLifetime(native, model, request);

		if (!lifetime.valid) return ineligible("lifetime-unavailable");

		if (!Number.isFinite(promptTokens) || promptTokens <= 0) {
			return ineligible("economics-unavailable");
		}

		const economics = warmEconomics(model, promptTokens);

		if (!economics.priced) return ineligible("economics-unavailable");

		const missCost = Math.max(0, economics.missPrice - economics.hitCost);

		const expectedSavings = DELEGATED_WAIT_CONTINUATION_PROBABILITY * missCost - economics.warmCost;

		if (expectedSavings < MINIMUM_EXPECTED_SAVINGS_USD) {
			return ineligible("insufficient-savings");
		}

		return {
			kind: "eligible",
			ttlMs: lifetime.ttlMs,
			intervalMs: lifetime.intervalMs,
			warmCost: economics.warmCost,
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
