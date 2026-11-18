// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	isProviderPayload,
	outgoingCacheRetention as resolveRetention,
} from "../../src/runtime/cache-warming-retention.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";

const compatibility = loadNativeCacheSupport();

assert.ok(compatibility.kind === "supported");

const native = compatibility.native;

const outgoingCacheRetention = resolveRetention.bind(undefined, native.getProviderEnvValue);

const model: Model<Api> = {
	id: "fixture",
	provider: "offline",
	name: "Offline",
	api: "anthropic-messages",
	baseUrl: "https://invalid.example",
	reasoning: false,
	input: ["text"],
	contextWindow: 1000,
	maxTokens: 100,
	cost: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
};

void test("Anthropic retention follows encoded cache controls, not the requested tier", () => {
	assert.equal(
		outgoingCacheRetention(model, { cacheRetention: "short" }, { cache_control: { type: "ephemeral", ttl: "1h" } }),
		"long",
	);
	assert.equal(
		outgoingCacheRetention(
			model,
			{ cacheRetention: "long" },
			{ messages: [{ content: [{ cache_control: { type: "ephemeral" } }] }] },
		),
		"short",
	);
	assert.equal(
		outgoingCacheRetention(model, { cacheRetention: "none" }, { cache_control: { type: "ephemeral", ttl: "1h" } }),
		"none",
	);
	assert.equal(outgoingCacheRetention(model, {}, {}), "none");
});

void test("mixed or unrecognized cache controls do not guess a lifetime", () => {
	assert.equal(
		outgoingCacheRetention(
			model,
			{},
			{
				system: [{ cache_control: { type: "ephemeral", ttl: "1h" } }],
				tools: [{ cache_control: { type: "ephemeral" } }],
			},
		),
		undefined,
	);
	assert.equal(outgoingCacheRetention(model, {}, { cache_control: { type: "ephemeral", ttl: "10m" } }), undefined);
	assert.equal(outgoingCacheRetention(model, {}, { cache_control: { type: "unknown" } }), undefined);
	assert.equal(isProviderPayload(null), false);
	assert.equal(isProviderPayload([]), false);
	assert.equal(outgoingCacheRetention(model, {}, undefined), undefined);
	assert.equal(
		outgoingCacheRetention(
			model,
			{},
			{
				tools: [
					{
						input_schema: {
							properties: { cache_control: { type: "ephemeral", ttl: "1h" } },
						},
					},
				],
			},
		),
		"none",
		"schema examples are not cache breakpoints",
	);
});

void test("OpenAI retention honors encoded policy and existing environment precedence", () => {
	const previous = process.env.PI_CACHE_RETENTION;
	process.env.PI_CACHE_RETENTION = "long";

	try {
		const responses = { ...model, api: "openai-responses" };
		assert.equal(outgoingCacheRetention(responses, {}, {}), "long");
		assert.equal(outgoingCacheRetention(responses, { env: { PI_CACHE_RETENTION: "short" } }, {}), "short");
		assert.equal(outgoingCacheRetention(responses, { cacheRetention: "short" }, {}), "short");
		assert.equal(
			outgoingCacheRetention(responses, { cacheRetention: "long" }, { prompt_cache_retention: "in_memory" }),
			"short",
		);
		assert.equal(outgoingCacheRetention(responses, {}, { prompt_cache_retention: "24h" }), "long");
		assert.equal(outgoingCacheRetention(responses, {}, { prompt_cache_retention: "unexpected" }), undefined);
	} finally {
		if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = previous;
	}
});

void test("Anthropic blocks without a recognizable cache control never decide the tier", () => {
	// A block that is an object without cache_control is skipped, so an all-skip body reads as "none".
	assert.equal(outgoingCacheRetention(model, {}, { tools: [{ name: "search" }] }), "none");
	// Non-array system/tools/message parts contribute no blocks.
	assert.equal(
		outgoingCacheRetention(model, {}, { system: "text", tools: "nope", cache_control: { type: "ephemeral" } }),
		"short",
	);
	// Message content that is not a block array contributes no blocks.
	assert.equal(
		outgoingCacheRetention(
			model,
			{},
			{ messages: [{ content: "plain" }], cache_control: { type: "ephemeral", ttl: "1h" } },
		),
		"long",
	);
	// A message entry that is not an object contributes no blocks.
	assert.equal(outgoingCacheRetention(model, {}, { messages: [7] }), "none");
	// Any single unrecognized ttl makes the whole body unreadable.
	assert.equal(
		outgoingCacheRetention(model, {}, { system: [{ cache_control: { type: "ephemeral", ttl: "30m" } }] }),
		undefined,
	);
});

void test("a body-level OpenAI policy overrides options and environment", () => {
	const previous = process.env.PI_CACHE_RETENTION;
	delete process.env.PI_CACHE_RETENTION;

	try {
		const completions = { ...model, api: "openai-completions" };
		assert.equal(
			outgoingCacheRetention(completions, { cacheRetention: "short" }, { prompt_cache_retention: "24h" }),
			"long",
		);
		assert.equal(
			outgoingCacheRetention(
				completions,
				{ env: { PI_CACHE_RETENTION: "long" } },
				{ prompt_cache_retention: "in_memory" },
			),
			"short",
		);
		// Without any encoded policy or configured tier, retention defaults to short.
		assert.equal(outgoingCacheRetention(completions, {}, {}), "short");
	} finally {
		if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = previous;
	}
});

void test("an unsupported provider api reads no retention from the body", () => {
	assert.equal(
		outgoingCacheRetention({ ...model, api: "google-genai" }, {}, { prompt_cache_retention: "24h" }),
		undefined,
	);
});
