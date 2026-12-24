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

export const DELEGATED_WAIT_CONTINUATION_PROBABILITY = 1;

const MINIMUM_EXPECTED_SAVINGS_USD = CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS;

interface CacheWarmRequestPolicy {
	readonly retention: CacheRetention;
	readonly replay: "supported" | "unsupported";
	readonly reasoning?: SimpleStreamOptions["reasoning"];
}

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

function ineligible(reason: IneligibleReason) {
	return { kind: "ineligible", reason } satisfies CacheWarmPlan;
}

function replaySupported(native: NativeCachePolicy, model: Model<Api>, request: CacheWarmRequestPolicy) {
	return request.replay === "supported" && native.isReplayable(model, { reasoning: request.reasoning });
}

function cacheLifetime(native: NativeCachePolicy, model: Model<Api>, request: CacheWarmRequestPolicy) {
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
		return { valid: false } satisfies { valid: true; ttlMs: number; intervalMs: number } | { valid: false };
	}

	return { valid: true, ttlMs, intervalMs } satisfies
		| { valid: true; ttlMs: number; intervalMs: number }
		| { valid: false };
}

function costsArePriced(hitCost: number, missPrice: number, warmCost: number) {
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

export function createCacheWarmPlanner(native: NativeCachePolicy) {
	return function planDelegatedCacheWarm(model: Model<Api>, request: CacheWarmRequestPolicy, promptTokens: number) {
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
		} satisfies CacheWarmPlan;
	};
}

function price(model: Model<Api>, tokens: Partial<Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite">>) {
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
