// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { createCacheWarmPlanner } from "../../src/runtime/cache-warming-policy.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";

const compatibility = loadNativeCacheSupport();

assert.ok(compatibility.kind === "supported", "the test SDK must support native cache policy reuse");

const nativePolicy = compatibility.native;

const planDelegatedCacheWarm = createCacheWarmPlanner(nativePolicy);

const model: Model<Api> = {
	id: "offline",
	name: "Offline fixture",
	provider: "offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 1_000_000,
	maxTokens: 1000,
	promptCache: { short: 300, long: 3600 },
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
};

void test("five-minute metadata produces a 270-second interval and uses the active-run continuation economics", () => {
	const plan = planDelegatedCacheWarm(model, { retention: "short", replay: "supported" }, 200_000);

	assert.equal(plan.kind, "eligible");

	if (plan.kind !== "eligible") return;
	assert.equal(plan.ttlMs, 300_000);
	assert.equal(plan.intervalMs, 270_000);
	// 200K cached tokens cost $0.10 to read, versus $1.25 to write again.
	// Warm cost is $0.10 + $0.000025; 100% * $1.15 - $0.100025 = $1.049975.
	assert.ok(Math.abs(plan.warmCost - 0.100025) < 1e-12);
	assert.ok(Math.abs(plan.expectedSavings - 1.049975) < 1e-12);
});

for (const [seconds, intervalMs] of [
	[11, 1000],
	[60, 50_000],
	[120, 108_000],
	[3600, 3_240_000],
]) {
	void test(`${seconds}-second metadata changes the deadline instead of assuming five minutes`, () => {
		const plan = planDelegatedCacheWarm(
			{ ...model, promptCache: { short: seconds } },
			{ retention: "short", replay: "supported" },
			200_000,
		);

		assert.equal(plan.kind, "eligible");

		if (plan.kind === "eligible") assert.equal(plan.intervalMs, intervalMs);
	});
}

void test("effective retention selects only the declared tier, including a provider's long override", () => {
	const long = planDelegatedCacheWarm(model, { retention: "long", replay: "supported" }, 200_000);

	assert.equal(long.kind, "eligible");

	if (long.kind === "eligible") assert.equal(long.intervalMs, 3_240_000);
	assert.deepEqual(
		planDelegatedCacheWarm(
			{ ...model, promptCache: { short: 300 } },
			{ retention: "long", replay: "supported" },
			200_000,
		),
		{ kind: "ineligible", reason: "lifetime-unavailable" },
	);
	assert.deepEqual(planDelegatedCacheWarm(model, { retention: "none", replay: "supported" }, 200_000), {
		kind: "ineligible",
		reason: "retention-disabled",
	});
});

void test("missing, unsafe and malformed lifetimes fail closed", () => {
	for (const seconds of [undefined, -1, 0, 10, NaN, Infinity]) {
		assert.deepEqual(
			planDelegatedCacheWarm(
				{ ...model, promptCache: { short: seconds } },
				{ retention: "short", replay: "supported" },
				200_000,
			),
			{ kind: "ineligible", reason: "lifetime-unavailable" },
		);
	}
});

void test("unsupported routes and budget-derived Anthropic thinking cannot replay", () => {
	assert.deepEqual(planDelegatedCacheWarm(model, { retention: "short", replay: "unsupported" }, 200_000), {
		kind: "ineligible",
		reason: "unsupported-replay",
	});
	assert.deepEqual(
		planDelegatedCacheWarm(model, { retention: "short", replay: "supported", reasoning: "high" }, 200_000),
		{ kind: "ineligible", reason: "unsupported-replay" },
	);
	assert.equal(
		planDelegatedCacheWarm(
			{ ...model, compat: { forceAdaptiveThinking: true } },
			{ retention: "short", replay: "supported", reasoning: "high" },
			200_000,
		).kind,
		"eligible",
	);
	assert.equal(
		planDelegatedCacheWarm(
			{ ...model, api: "openai-responses" },
			{ retention: "short", replay: "supported", reasoning: "high" },
			200_000,
		).kind,
		"eligible",
	);
});

void test("owned work does not override missing economics or insufficient expected savings", () => {
	for (const tokens of [0, -1, NaN, Infinity]) {
		assert.deepEqual(planDelegatedCacheWarm(model, { retention: "short", replay: "supported" }, tokens), {
			kind: "ineligible",
			reason: "economics-unavailable",
		});
	}

	// Per token: miss $5.75/M, warm read $0.5/M, plus $0.000025 output.
	// 9,000 tokens: $0.05175 - $0.004525 = $0.047225, below the $0.05 floor.
	assert.deepEqual(planDelegatedCacheWarm(model, { retention: "short", replay: "supported" }, 9_000), {
		kind: "ineligible",
		reason: "insufficient-savings",
	});
	assert.deepEqual(
		planDelegatedCacheWarm(
			{ ...model, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
			{ retention: "short", replay: "supported" },
			200_000,
		),
		{ kind: "ineligible", reason: "economics-unavailable" },
	);
	assert.deepEqual(
		planDelegatedCacheWarm(
			{ ...model, cost: { ...model.cost, cacheRead: NaN } },
			{ retention: "short", replay: "supported" },
			200_000,
		),
		{ kind: "ineligible", reason: "economics-unavailable" },
	);
});

void test("a 100,000-token prompt qualifies only under the approved active-run pricing assumption", () => {
	// 100% * ($0.575 - $0.05) - $0.000025 = $0.524975; 15% would give $0.036.
	// 10,000 tokens: $0.0575 - $0.005025 = $0.052475, just above the floor.
	for (const [tokens, savings] of [
		[100_000, 0.524975],
		[10_000, 0.052475],
	]) {
		const plan = planDelegatedCacheWarm(model, { retention: "short", replay: "supported" }, tokens);

		assert.equal(plan.kind, "eligible");

		if (plan.kind === "eligible") assert.ok(Math.abs(plan.expectedSavings - savings) < 1e-9);
	}
});

void test("request-wide price tiers apply to the full prompt, and no-write pricing uses input prices", () => {
	const tiered = {
		...model,
		cost: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 1,
			tiers: [
				{
					inputTokensAbove: 100_000,
					input: 5,
					output: 25,
					cacheRead: 0.5,
					cacheWrite: 6.25,
				},
			],
		},
	};

	// At exactly the threshold the base tier applies: reads are free, so the
	// warm cost is zero. Above it, the tier's read price makes it $0.100025.
	const atThreshold = planDelegatedCacheWarm(tiered, { retention: "short", replay: "supported" }, 100_000);

	assert.equal(atThreshold.kind, "eligible");

	if (atThreshold.kind === "eligible") assert.equal(atThreshold.warmCost, 0);

	const plan = planDelegatedCacheWarm(tiered, { retention: "short", replay: "supported" }, 200_000);

	assert.equal(plan.kind, "eligible");

	if (plan.kind === "eligible") assert.ok(Math.abs(plan.warmCost - 0.100025) < 1e-12);

	const noWrite = planDelegatedCacheWarm(
		{ ...model, cost: { ...model.cost, input: 6.25, cacheWrite: 0 } },
		{ retention: "short", replay: "supported" },
		200_000,
	);

	assert.deepEqual(noWrite, plan);
});
