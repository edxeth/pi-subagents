import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { Api, CacheRetention, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import type { NativeCacheSupport } from "./cache-warming-runtime.ts";

// Provider payloads are external JSON. Every field stays `Unknown` in its
// schema and is compared against literals below, so a malformed field can only
// make retention undetectable, never throw.
const PROVIDER_PAYLOAD_SCHEMA = Type.Object({
	cache_control: Type.Optional(Type.Unknown()),
	system: Type.Optional(Type.Unknown()),
	tools: Type.Optional(Type.Unknown()),
	messages: Type.Optional(Type.Unknown()),
	prompt_cache_retention: Type.Optional(Type.Unknown()),
});

const MESSAGE_SCHEMA = Type.Object({ content: Type.Optional(Type.Unknown()) });

const CACHE_BLOCK_SCHEMA = Type.Object({ cache_control: Type.Optional(Type.Unknown()) });

const CACHE_CONTROL_SCHEMA = Type.Object({ type: Type.Optional(Type.Unknown()), ttl: Type.Optional(Type.Unknown()) });

/** A request body a provider adapter produced: a non-null, non-array object. */
export type ProviderPayload = Static<typeof PROVIDER_PAYLOAD_SCHEMA>;

/** True when a payload hook value is a request body this module can inspect. */
export function isProviderPayload(value: unknown): value is ProviderPayload {
	return Value.Check(PROVIDER_PAYLOAD_SCHEMA, value);
}

/**
 * Request parts an Anthropic cache control can ride on, outermost body first.
 * ProviderPayload doubles as this module's shape for any inspectable request
 * part: every field is optional, so a malformed part only fails its checks.
 */
function collectAnthropicBlocks(body: ProviderPayload): ProviderPayload[] {
	const blocks: ProviderPayload[] = [body];

	for (const part of [body.system, body.tools]) {
		if (Array.isArray(part)) blocks.push(...part);
	}

	if (Array.isArray(body.messages)) {
		for (const message of body.messages) blocks.push(...contentBlocksOfMessage(message));
	}

	return blocks;
}

/** Content blocks of one Anthropic message; malformed or non-array content contributes nothing. */
function contentBlocksOfMessage(message: ProviderPayload): ProviderPayload[] {
	const content = Value.Check(MESSAGE_SCHEMA, message) ? message.content : undefined;

	return Array.isArray(content) ? content : [];
}

/** What one request block's `cache_control` says about retention. */
type BlockRetention = { kind: "absent" } | { kind: "tier"; retention: CacheRetention } | { kind: "unrecognized" };

/** The retention a cache-control TTL encodes; an hour is long, absent or five minutes is short. */
function recognizedRetention(ttl: ProviderPayload["prompt_cache_retention"]): CacheRetention | undefined {
	if (ttl === "1h") return "long";

	if (ttl === undefined || ttl === "5m") return "short";

	return undefined;
}

function blockCacheTier(block: ProviderPayload): BlockRetention {
	const control = Value.Check(CACHE_BLOCK_SCHEMA, block) ? block.cache_control : undefined;

	if (!Value.Check(CACHE_CONTROL_SCHEMA, control)) return { kind: "absent" };

	if (control.type !== "ephemeral") return { kind: "unrecognized" };

	const retention = recognizedRetention(control.ttl);

	return retention === undefined ? { kind: "unrecognized" } : { kind: "tier", retention };
}

/** Retention encoded in an Anthropic body's cache controls, or undefined when they disagree. */
function anthropicRetention(body: ProviderPayload): CacheRetention | undefined {
	const tiers = new Set<CacheRetention>();

	for (const block of collectAnthropicBlocks(body)) {
		const blockRetention = blockCacheTier(block);

		if (blockRetention.kind === "unrecognized") return undefined;

		if (blockRetention.kind === "tier") tiers.add(blockRetention.retention);
	}

	// Mixed retention needs per-prefix economics, which neither this adapter
	// nor Pi's single-tier warmer models. Do not guess which prefix survives.
	return tiers.size === 0 ? "none" : tiers.size === 1 ? [...tiers][0] : undefined;
}

/** The tier the warmer is configured for: the launch option wins over the environment. */
function configuredCacheRetention(
	getProviderEnvValue: NativeCacheSupport["getProviderEnvValue"],
	options: ModelsSimpleStreamOptions,
): CacheRetention {
	const configured = getProviderEnvValue("PI_CACHE_RETENTION", options.env);

	return options.cacheRetention ?? (configured === "long" ? "long" : "short");
}

/** Retention encoded in an OpenAI body's `prompt_cache_retention` field. */
function openaiRetention(
	getProviderEnvValue: NativeCacheSupport["getProviderEnvValue"],
	options: ModelsSimpleStreamOptions,
	body: ProviderPayload,
): CacheRetention | undefined {
	if (body.prompt_cache_retention === "24h") return "long";

	if (body.prompt_cache_retention === "in_memory") return "short";

	if (body.prompt_cache_retention !== undefined) return undefined;

	return configuredCacheRetention(getProviderEnvValue, options);
}

/** Read the retention encoded by the provider, after option overrides and Pi's payload hooks. */
export function outgoingCacheRetention(
	getProviderEnvValue: NativeCacheSupport["getProviderEnvValue"],
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	body: ProviderPayload | undefined,
): CacheRetention | undefined {
	if (options.cacheRetention === "none") return "none";

	if (!body) return undefined;

	if (model.api === "anthropic-messages") return anthropicRetention(body);

	if (model.api !== "openai-responses" && model.api !== "openai-completions") return undefined;

	return openaiRetention(getProviderEnvValue, options, body);
}
