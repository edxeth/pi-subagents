import type {
	Api,
	CacheRetention,
	Model,
	ModelsSimpleStreamOptions,
} from "@earendil-works/pi-ai";
import type { NativeCacheSupport } from "./cache-warming-runtime.ts";

function record(value: unknown): Record<string, unknown> | undefined {
	// SAFETY: This boundary accepts only non-null, non-array objects and reads
	// their properties as unknown until each provider field is checked below.
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

/** Read the retention encoded by the provider, after option overrides and Pi's payload hooks. */
export function outgoingCacheRetention(
	getProviderEnvValue: NativeCacheSupport["getProviderEnvValue"],
	model: Model<Api>,
	options: ModelsSimpleStreamOptions,
	payload: unknown,
): CacheRetention | undefined {
	if (options.cacheRetention === "none") return "none";
	const body = record(payload);
	if (!body) return undefined;
	if (model.api === "anthropic-messages") {
		const blocks: unknown[] = [body];
		if (Array.isArray(body.system)) blocks.push(...body.system);
		if (Array.isArray(body.tools)) blocks.push(...body.tools);
		if (Array.isArray(body.messages)) {
			for (const message of body.messages) {
				const content = record(message)?.content;
				if (Array.isArray(content)) blocks.push(...content);
			}
		}
		const tiers = new Set<CacheRetention>();
		for (const block of blocks) {
			const control = record(record(block)?.cache_control);
			if (!control) continue;
			if (control.type !== "ephemeral") return undefined;
			if (control.ttl === "1h") tiers.add("long");
			else if (control.ttl === undefined || control.ttl === "5m")
				tiers.add("short");
			else return undefined;
		}
		// Mixed retention needs per-prefix economics, which neither this adapter
		// nor Pi's single-tier warmer models. Do not guess which prefix survives.
		return tiers.size === 0
			? "none"
			: tiers.size === 1
				? [...tiers][0]
				: undefined;
	}
	if (model.api !== "openai-responses" && model.api !== "openai-completions")
		return undefined;
	if (body.prompt_cache_retention === "24h") return "long";
	if (body.prompt_cache_retention === "in_memory") return "short";
	if (body.prompt_cache_retention !== undefined) return undefined;
	const configured = getProviderEnvValue("PI_CACHE_RETENTION", options.env);
	return options.cacheRetention ?? (configured === "long" ? "long" : "short");
}
