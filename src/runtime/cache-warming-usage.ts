import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type {
	CustomEntry,
	ExtensionAPI,
	ExtensionContext,
	ExtensionRunner,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { resolveSessionArtifactPath } from "../artifact-storage.ts";
import type { NativeCacheSupport } from "./cache-warming-runtime.ts";
import type { DelegatedWarmUsage } from "./delegated-cache-warmer.ts";

const USAGE_ENTRY = "subagent_cache_warm_usage";

/** The live session the renderer reads to find back-to-back warms, as Pi's chat shows them. */
export interface CacheWarmTranscript {
	/** The current branch, root first. */
	getBranch(): readonly SessionEntry[];
	/** Whether a custom entry type has a chat renderer; Pi draws nothing for one without. */
	rendersCustomType(customType: string): boolean;
}

/** The transcript of a bound session; `runner` is the session's captured extension runner, if any. */
export function cacheWarmTranscript(ctx: ExtensionContext, runner: ExtensionRunner | undefined): CacheWarmTranscript {
	return {
		getBranch: () => ctx.sessionManager.getBranch(),
		// Without the runner an unknown type counts as drawn: that can split a line, never hide a cost.
		rendersCustomType: (customType) => !runner || runner.getEntryRenderer(customType) !== undefined,
	};
}

/** What one persisted warm shows: its cost, an unknown outcome, or nothing. */
type WarmNotice = { kind: "warmed"; cost: number } | { kind: "unknown" } | undefined;

const COUNTER_SCHEMA = Type.Optional(Type.Union([Type.Number(), Type.Null()]));

/** The fields a warm notice reads. Session files are not validated, and JSON writes a NaN counter as null. */
const WARM_USAGE_SCHEMA = Type.Object({
	cancelled: Type.Optional(Type.Boolean()),
	failed: Type.Optional(Type.Boolean()),
	usage: Type.Object({
		input: COUNTER_SCHEMA,
		output: COUNTER_SCHEMA,
		cacheRead: COUNTER_SCHEMA,
		cacheWrite: COUNTER_SCHEMA,
		reasoning: COUNTER_SCHEMA,
		totalTokens: COUNTER_SCHEMA,
		cost: Type.Object({ total: Type.Number() }),
	}),
});

function warmNotice(entry: CustomEntry): WarmNotice {
	const { data } = entry;

	if (!Value.Check(WARM_USAGE_SCHEMA, data) || data.cancelled || data.failed || !Number.isFinite(data.usage.cost.total))
		return undefined;
	const { usage } = data;

	// Some providers omit the total while reporting individual counters. Zero
	// prices are valid; only token counters distinguish usage from default zeros.
	const hasTokenUsage = [
		usage.input,
		usage.output,
		usage.cacheRead,
		usage.cacheWrite,
		usage.reasoning,
		usage.totalTokens,
	].some((tokens) => Number.isFinite(tokens) && (tokens ?? 0) > 0);

	return hasTokenUsage ? { kind: "warmed", cost: usage.cost.total } : { kind: "unknown" };
}

/** Entries Pi's chat draws nothing for, so warms on either side of them stay back to back. */
function drawsNothing(entry: SessionEntry, transcript: CacheWarmTranscript): boolean {
	switch (entry.type) {
		case "label":
		case "session_info":
		case "model_change":
		case "thinking_level_change":
		case "context_edit":
			return true;
		case "usage":
			return entry.kind !== "cache_warm";
		case "custom_message":
			return !entry.display;
		case "custom":
			return entry.customType === USAGE_ENTRY
				? warmNotice(entry) === undefined
				: !transcript.rendersCustomType(entry.customType);
		default:
			return false;
	}
}

/** A run of back-to-back warms, oldest first, with the cost each one reported. */
type WarmRun = ReadonlyArray<{ readonly id: string; readonly cost: number }>;

/**
 * The run of back-to-back warms that `entryId` belongs to, like Pi's own
 * notice, which adds a warm to the previous line while nothing else was drawn
 * after it. Undefined when the entry is not a shown warm on this branch.
 */
function findWarmRun(
	branch: readonly SessionEntry[],
	entryId: string,
	transcript: CacheWarmTranscript,
): WarmRun | undefined {
	let run: Array<{ id: string; cost: number }> = [];
	let found = false;

	for (const entry of branch) {
		const notice = entry.type === "custom" && entry.customType === USAGE_ENTRY ? warmNotice(entry) : undefined;

		if (notice?.kind === "warmed") {
			run.push({ id: entry.id, cost: notice.cost });
			found ||= entry.id === entryId;
			continue;
		}

		if (drawsNothing(entry, transcript)) continue;

		if (found) return run;
		run = [];
	}

	return found ? run : undefined;
}

/** The cost a line drawn by `fromId` shows: that warm and every later one in its run. */
function costFrom(run: WarmRun, fromId: string): number {
	return run.slice(run.findIndex((warm) => warm.id === fromId)).reduce((total, warm) => total + warm.cost, 0);
}

/**
 * Show persisted usage without adding warm responses or notices to model context.
 * Back-to-back warms show as one `Cache warmed: $<total>` line, as Pi shows its own.
 * `loadNative` runs only when an entry renders, so startup does not load Pi's native helpers.
 */
export function registerCacheWarmUsageRenderer(
	pi: ExtensionAPI,
	loadNative: () => NativeCacheSupport | undefined,
	transcript: () => CacheWarmTranscript | undefined,
): void {
	/** Per run, keyed by its first warm: the warm that drew its line, the line, and the cost it shows. */
	const lines = new Map<string, { shown: { fromId: string; total: number }; component: Component }>();

	pi.registerEntryRenderer<DelegatedWarmUsage>(USAGE_ENTRY, (entry, _options, theme) => {
		const native = loadNative();
		const notice = warmNotice(entry);

		if (!native?.showCacheWarmingNotices(pi.getSettings()) || !notice) return undefined;

		if (notice.kind === "unknown")
			return new native.ThemedText(
				() => theme.fg("dim", "Cache refresh returned no token usage. Cache status and cost are unknown."),
				1,
				0,
			);

		const run = currentRun(entry.id) ?? [{ id: entry.id, cost: notice.cost }];
		const headId = run[0]?.id ?? entry.id;
		const drawn = lines.get(headId);

		// A later warm of a run whose line is drawn raises that line's total and draws nothing itself.
		if (drawn && headId !== entry.id) {
			drawn.shown.total = costFrom(run, drawn.shown.fromId);
			drawn.component.invalidate();

			return undefined;
		}

		// CustomEntryComponent supplies the same leading Spacer(1) as Pi's
		// native addCacheWarmingUsage. Match its component and padding exactly.
		const shown = { fromId: entry.id, total: costFrom(run, entry.id) };
		const component = new native.ThemedText(() => theme.fg("dim", native.formatCacheWarmingUsage(shown.total)), 1, 0);
		lines.set(headId, { shown, component });

		return component;
	});

	function currentRun(entryId: string): WarmRun | undefined {
		const session = transcript();

		if (!session) return undefined;

		try {
			return findWarmRun(session.getBranch(), entryId, session);
		} catch {
			// A replaced session's context throws when read; draw this warm on its own line.
			return undefined;
		}
	}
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
