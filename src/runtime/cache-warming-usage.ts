import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveSessionArtifactPath } from "../artifact-storage.ts";
import type { NativeCacheSupport } from "./cache-warming-runtime.ts";
import type { DelegatedWarmUsage } from "./delegated-cache-warmer.ts";

const USAGE_ENTRY = "subagent_cache_warm_usage";

/**
 * Show persisted usage without adding warm responses or notices to model context.
 * `loadNative` runs only when an entry renders, so startup does not load Pi's native helpers.
 */
export function registerCacheWarmUsageRenderer(
	pi: ExtensionAPI,
	loadNative: () => NativeCacheSupport | undefined,
): void {
	pi.registerEntryRenderer<DelegatedWarmUsage>(USAGE_ENTRY, (entry, _options, theme) => {
		const native = loadNative();

		if (
			!native?.showCacheWarmingNotices(pi.getSettings()) ||
			entry.data?.cancelled ||
			entry.data?.failed ||
			!entry.data?.usage?.cost ||
			!Number.isFinite(entry.data.usage.cost.total)
		)
			return undefined;
		const { usage } = entry.data;

		// Some providers omit the total while reporting individual counters. Zero
		// prices are valid; only token counters distinguish usage from default zeros.
		const hasTokenUsage = [
			usage.input,
			usage.output,
			usage.cacheRead,
			usage.cacheWrite,
			usage.reasoning ?? 0,
			usage.totalTokens,
		].some((tokens) => Number.isFinite(tokens) && tokens > 0);

		const text = hasTokenUsage
			? native.formatCacheWarmingUsage(entry.data)
			: "Cache refresh returned no token usage. Cache status and cost are unknown.";

		// CustomEntryComponent supplies the same leading Spacer(1) as Pi's
		// native addCacheWarmingUsage. Match its component and padding exactly.
		return new native.ThemedText(() => theme.fg("dim", text), 1, 0);
	});
}

/** Bind accounting to its original session; late responses must never write into a replacement session. */
export function createCacheWarmUsageRecorder(pi: ExtensionAPI, ctx: ExtensionContext) {
	const sessionId = ctx.sessionManager.getSessionId();

	const lateUsagePath = resolveSessionArtifactPath(ctx.cwd, sessionId, "late-cache-warming-usage.jsonl");

	let closed = false;

	if (existsSync(lateUsagePath) && ctx.hasUI)
		ctx.ui.notify(`Cache refresh usage after an earlier shutdown is recorded in ${lateUsagePath}`, "warning");

	return {
		/** Record actual returned usage, including a response that arrived after cancellation. */
		record(entry: DelegatedWarmUsage): void {
			let persisted = false;

			if (!closed && ctx.sessionManager.getSessionId() === sessionId) {
				try {
					pi.appendEntry(USAGE_ENTRY, entry);
					persisted = true;
				} catch {
					/* Reload may have invalidated this extension runtime. */
				}
			}

			if (!persisted) {
				mkdirSync(dirname(lateUsagePath), { recursive: true, mode: 0o700 });
				appendFileSync(lateUsagePath, `${JSON.stringify(entry)}\n`, {
					mode: 0o600,
				});
				process.stderr.write(`Cache refresh usage saved to ${lateUsagePath}\n`);

				return;
			}
		},
		/** Stop using the old Pi runtime but retain the late-response accounting destination. */
		close(): void {
			if (closed) return;
			closed = true;
		},
	};
}
