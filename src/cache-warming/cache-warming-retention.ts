import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import type { Api, CacheRetention, Model, ModelsSimpleStreamOptions } from "@earendil-works/pi-ai";
import type { NativeCacheSupport } from "./cache-warming-runtime.ts";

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

type ProviderPayload = Static<typeof PROVIDER_PAYLOAD_SCHEMA>;

function collectAnthropicBlocks(body: ProviderPayload) {
	const blocks: ProviderPayload[] = [body];

	for (const part of [body.system, body.tools]) {
		if (Array.isArray(part)) blocks.push(...part);
	}

	if (Array.isArray(body.messages)) {
		for (const message of body.messages) blocks.push(...contentBlocksOfMessage(message));
	}

	return blocks;
}

function contentBlocksOfMessage(message: ProviderPayload) {
	const content = Value.Check(MESSAGE_SCHEMA, message) ? message.content : undefined;

	return (Array.isArray(content) ? content : []) satisfies ProviderPayload[];
}

type BlockRetention = { kind: "absent" } | { kind: "tier"; retention: CacheRetention } | { kind: "unrecognized" };

function recognizedRetention(ttl: ProviderPayload["prompt_cache_retention"]) {
	if (ttl === "1h") return "long";

	if (ttl === undefined || ttl === "5m") return "short";

	return undefined;
}

function blockCacheTier(block: ProviderPayload) {
	const control = Value.Check(CACHE_BLOCK_SCHEMA, block) ? block.cache_control : undefined;

	if (!Value.Check(CACHE_CONTROL_SCHEMA, control)) return { kind: "absent" } satisfies BlockRetention;

	if (control.type !== "ephemeral") return { kind: "unrecognized" } satisfies BlockRetention;

	const retention = recognizedRetention(control.ttl);

	return (retention === undefined ? { kind: "unrecognized" } : { kind: "tier", retention }) satisfies BlockRetention;
}

function anthropicRetention(body: ProviderPayload) {
	const tiers = new Set<CacheRetention>();

	for (const block of collectAnthropicBlocks(body)) {
		const blockRetention = blockCacheTier(block);

		if (blockRetention.kind === "unrecognized") return undefined;

		if (blockRetention.kind === "tier") tiers.add(blockRetention.retention);
	}

	return tiers.size === 0 ? "none" : tiers.size === 1 ? [...tiers][0] : undefined;
}

type ProviderEnvReader = NativeCacheSupport["getProviderEnvValue"];

function configuredCacheRetention(options: ModelsSimpleStreamOptions, getProviderEnvValue: ProviderEnvReader) {
	const configured = getProviderEnvValue("PI_CACHE_RETENTION", options.env);

	return options.cacheRetention ?? (configured === "long" ? "long" : "short");
}

function openaiRetention(
	body: ProviderPayload,
	options: ModelsSimpleStreamOptions,
	getProviderEnvValue: ProviderEnvReader,
) {
	if (body.prompt_cache_retention === "24h") return "long";

	if (body.prompt_cache_retention === "in_memory") return "short";

	if (body.prompt_cache_retention !== undefined) return undefined;

	return configuredCacheRetention(options, getProviderEnvValue);
}

export type OutgoingPayload = Parameters<NonNullable<ModelsSimpleStreamOptions["onPayload"]>>[0];

type RetentionReader = (
	body: ProviderPayload,
	options: ModelsSimpleStreamOptions,
	getProviderEnvValue: ProviderEnvReader,
) => CacheRetention | undefined;

const RETENTION_READERS: ReadonlyMap<Api, RetentionReader> = new Map<Api, RetentionReader>([
	["anthropic-messages", anthropicRetention],
	["openai-responses", openaiRetention],
	["openai-completions", openaiRetention],
]);

export function encodesReadableRetention(api: Api) {
	return RETENTION_READERS.has(api);
}

export function outgoingCacheRetention(
	getProviderEnvValue: ProviderEnvReader,
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	payload: OutgoingPayload,
) {
	if (options.cacheRetention === "none") return "none";

	if (!Value.Check(PROVIDER_PAYLOAD_SCHEMA, payload)) return undefined;

	return RETENTION_READERS.get(model.api)?.(payload, options, getProviderEnvValue);
}
