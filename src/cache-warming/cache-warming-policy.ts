import {
	type Api,
	CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS,
	type CacheRetention,
	evaluateCacheWarming,
	getCacheWarmingDelayMs,
	getPromptCacheTtlMs,
	isCacheWarmingReplayable,
	type Model,
	type SimpleStreamOptions,
} from "@earendil-works/pi-ai";

export const DELEGATED_WAIT_CONTINUATION_PROBABILITY = 1;

const MINIMUM_EXPECTED_SAVINGS_USD = CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS;

interface CacheWarmRequestPolicy {
	readonly retention: CacheRetention;
	readonly reasoning?: SimpleStreamOptions["reasoning"];
}

export interface EligibleCacheWarmPlan {
	readonly kind: "eligible";
	readonly ttlMs: number;
	readonly intervalMs: number;
	readonly warmCost: number;
	readonly missCost: number;
	readonly expectedSavings: number;
}

interface IneligibleCacheWarmPlan {
	readonly kind: "ineligible";
	readonly reason:
		| "unsupported-replay"
		| "retention-disabled"
		| "lifetime-unavailable"
		| "economics-unavailable"
		| "insufficient-savings";
}

export type CacheWarmPlan = EligibleCacheWarmPlan | IneligibleCacheWarmPlan;

function ineligible(reason: IneligibleCacheWarmPlan["reason"]) {
	return { kind: "ineligible", reason } satisfies CacheWarmPlan;
}

function cacheLifetime(model: Model<Api>, retention: CacheRetention) {
	const ttlMs = getPromptCacheTtlMs(model, { cacheRetention: retention });

	if (ttlMs === undefined || !Number.isFinite(ttlMs)) return undefined;
	const intervalMs = getCacheWarmingDelayMs(ttlMs);

	return intervalMs === undefined ? undefined : { ttlMs, intervalMs };
}

function warmPrices(model: Model<Api>, promptTokens: number) {
	const { warmCost, missCost, economicsAvailable } = evaluateCacheWarming(model, promptTokens, "streaming");
	const priced = economicsAvailable && Number.isFinite(warmCost) && Number.isFinite(missCost) && warmCost >= 0;

	return priced ? { warmCost, missCost } : undefined;
}

export function planDelegatedCacheWarm(model: Model<Api>, request: CacheWarmRequestPolicy, promptTokens: number) {
	if (!isCacheWarmingReplayable(model, { reasoning: request.reasoning })) return ineligible("unsupported-replay");

	if (request.retention === "none") return ineligible("retention-disabled");
	const lifetime = cacheLifetime(model, request.retention);

	if (!lifetime) return ineligible("lifetime-unavailable");
	const prices = warmPrices(model, promptTokens);

	if (!prices) return ineligible("economics-unavailable");
	const expectedSavings = DELEGATED_WAIT_CONTINUATION_PROBABILITY * prices.missCost - prices.warmCost;

	if (expectedSavings < MINIMUM_EXPECTED_SAVINGS_USD) return ineligible("insufficient-savings");

	return { kind: "eligible", ...lifetime, ...prices, expectedSavings } satisfies CacheWarmPlan;
}
