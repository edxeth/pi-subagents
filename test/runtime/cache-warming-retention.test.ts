import assert from "node:assert/strict";
import { test } from "node:test";
import type { Api, Model } from "@earendil-works/pi-ai";
import { outgoingCacheRetention as resolveRetention } from "../../src/runtime/cache-warming-retention.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";

const compatibility = loadNativeCacheSupport();
assert.ok(compatibility.kind === "supported");
const native = compatibility.native;
const outgoingCacheRetention = resolveRetention.bind(
	undefined,
	native.getProviderEnvValue,
);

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

test("Anthropic retention follows encoded cache controls, not the requested tier", () => {
	assert.equal(
		outgoingCacheRetention(
			model,
			{ cacheRetention: "short" },
			{ cache_control: { type: "ephemeral", ttl: "1h" } },
		),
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
		outgoingCacheRetention(
			model,
			{ cacheRetention: "none" },
			{ cache_control: { type: "ephemeral", ttl: "1h" } },
		),
		"none",
	);
	assert.equal(outgoingCacheRetention(model, {}, {}), "none");
});

test("mixed or unrecognized cache controls do not guess a lifetime", () => {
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
	assert.equal(
		outgoingCacheRetention(
			model,
			{},
			{ cache_control: { type: "ephemeral", ttl: "10m" } },
		),
		undefined,
	);
	assert.equal(
		outgoingCacheRetention(model, {}, { cache_control: { type: "unknown" } }),
		undefined,
	);
	assert.equal(outgoingCacheRetention(model, {}, null), undefined);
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

test("OpenAI retention honors encoded policy and existing environment precedence", () => {
	const previous = process.env.PI_CACHE_RETENTION;
	process.env.PI_CACHE_RETENTION = "long";
	try {
		const responses = { ...model, api: "openai-responses" };
		assert.equal(outgoingCacheRetention(responses, {}, {}), "long");
		assert.equal(
			outgoingCacheRetention(
				responses,
				{ env: { PI_CACHE_RETENTION: "short" } },
				{},
			),
			"short",
		);
		assert.equal(
			outgoingCacheRetention(responses, { cacheRetention: "short" }, {}),
			"short",
		);
		assert.equal(
			outgoingCacheRetention(
				responses,
				{ cacheRetention: "long" },
				{ prompt_cache_retention: "in_memory" },
			),
			"short",
		);
		assert.equal(
			outgoingCacheRetention(responses, {}, { prompt_cache_retention: "24h" }),
			"long",
		);
		assert.equal(
			outgoingCacheRetention(
				responses,
				{},
				{ prompt_cache_retention: "unexpected" },
			),
			undefined,
		);
	} finally {
		if (previous === undefined) delete process.env.PI_CACHE_RETENTION;
		else process.env.PI_CACHE_RETENTION = previous;
	}
});
