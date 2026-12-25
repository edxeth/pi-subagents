import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type {
	CustomEntry,
	ExtensionAPI,
	ExtensionContext,
	ExtensionRunner,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import type { Component } from "@earendil-works/pi-tui";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { getSessionCacheDir } from "../cache-paths.ts";
import type { NativeCacheSupport } from "./cache-warming-runtime.ts";

const USAGE_ENTRY = "subagent_cache_warm_usage";

const BILLED_AFTER_WAIT_ENDED_KIND = "cache_warm_cancelled";

export interface DelegatedWarmUsage {
	readonly provider: string;
	readonly model: string;
	readonly usage: Usage;
	readonly requestStartedAt: number;
	readonly attemptedAt: number;
	readonly cancelled: boolean;
	readonly failed?: true;
}

export interface CacheWarmTranscript {
	getBranch(): readonly SessionEntry[];
	rendersCustomType(customType: string): boolean;
}

export function cacheWarmTranscript(ctx: ExtensionContext, runner: ExtensionRunner | undefined) {
	return {
		getBranch: () => ctx.sessionManager.getBranch(),
		rendersCustomType: (customType) => !runner || runner.getEntryRenderer(customType) !== undefined,
	} satisfies CacheWarmTranscript;
}

type WarmNotice = { kind: "warmed"; cost: number } | { kind: "unknown" } | undefined;

const COUNTER_SCHEMA = Type.Optional(Type.Union([Type.Number(), Type.Null()]));

const STORED_USAGE_SCHEMA = Type.Object({
	input: COUNTER_SCHEMA,
	output: COUNTER_SCHEMA,
	cacheRead: COUNTER_SCHEMA,
	cacheWrite: COUNTER_SCHEMA,
	reasoning: COUNTER_SCHEMA,
	totalTokens: COUNTER_SCHEMA,
	cost: Type.Object({ total: Type.Number() }),
});

const WARM_USAGE_SCHEMA = Type.Object({
	cancelled: Type.Optional(Type.Boolean()),
	failed: Type.Optional(Type.Boolean()),
	usage: STORED_USAGE_SCHEMA,
});

export function reportsTokens(usage: Static<typeof STORED_USAGE_SCHEMA>) {
	return [usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.reasoning, usage.totalTokens].some(
		(tokens) => Number.isFinite(tokens) && (tokens ?? 0) > 0,
	);
}

function warmNotice(entry: CustomEntry) {
	const { data } = entry;

	if (!Value.Check(WARM_USAGE_SCHEMA, data) || data.cancelled || data.failed || !Number.isFinite(data.usage.cost.total))
		return undefined;
	const { usage } = data;

	return (reportsTokens(usage) ? { kind: "warmed", cost: usage.cost.total } : { kind: "unknown" }) satisfies WarmNotice;
}

function drawsNothing(entry: SessionEntry, transcript: CacheWarmTranscript) {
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

type WarmRun = ReadonlyArray<{ readonly id: string; readonly cost: number }>;

function findWarmRun(branch: readonly SessionEntry[], entryId: string, transcript: CacheWarmTranscript) {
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

function costFrom(run: WarmRun, fromId: string) {
	return run.slice(run.findIndex((warm) => warm.id === fromId)).reduce((total, warm) => total + warm.cost, 0);
}

export function registerCacheWarmUsageRenderer(
	pi: ExtensionAPI,
	loadNative: () => NativeCacheSupport | undefined,
	transcript: () => CacheWarmTranscript | undefined,
) {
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

		if (drawn && headId !== entry.id) {
			drawn.shown.total = costFrom(run, drawn.shown.fromId);
			drawn.component.invalidate();

			return undefined;
		}

		const shown = { fromId: entry.id, total: costFrom(run, entry.id) };
		const component = new native.ThemedText(() => theme.fg("dim", native.formatCacheWarmingUsage(shown.total)), 1, 0);
		lines.set(headId, { shown, component });

		return component;
	});

	function currentRun(entryId: string) {
		const session = transcript();

		if (!session) return undefined;

		try {
			return findWarmRun(session.getBranch(), entryId, session);
		} catch {
			return undefined;
		}
	}
}

// WARNING: Pi before 1.8.0 has no appendUsage; there every warm stays a custom entry outside Pi's totals.
type WarmUsageWriter = Pick<ExtensionAPI, "appendEntry"> & Partial<Pick<ExtensionAPI, "appendUsage">>;

function persistWarm(pi: WarmUsageWriter, entry: DelegatedWarmUsage) {
	// WARNING: Pi counts no failed warm, and only our custom entry draws the "no token usage" notice.
	if (!pi.appendUsage || entry.failed || !reportsTokens(entry.usage)) {
		pi.appendEntry(USAGE_ENTRY, entry);

		return;
	}

	// WARNING: never also write the custom entry: Pi draws a cache_warm entry's notice itself, so both would show two lines.
	pi.appendUsage({
		kind: entry.cancelled ? BILLED_AFTER_WAIT_ENDED_KIND : "cache_warm",
		provider: entry.provider,
		model: entry.model,
		usage: entry.usage,
	});
}

export function createCacheWarmUsageRecorder(
	pi: WarmUsageWriter,
	ctx: ExtensionContext,
	writeNotice: (line: string) => void = (line) => {
		process.stderr.write(line);
	},
) {
	const sessionId = ctx.sessionManager.getSessionId();

	const lateUsagePath = join(getSessionCacheDir(ctx.cwd, sessionId), "late-cache-warming-usage.jsonl");

	let closed = false;

	if (existsSync(lateUsagePath) && ctx.hasUI)
		ctx.ui.notify(`Cache refresh usage after an earlier shutdown is recorded in ${lateUsagePath}`, "warning");

	return {
		record(entry: DelegatedWarmUsage) {
			if (!closed && ctx.sessionManager.getSessionId() === sessionId) {
				try {
					persistWarm(pi, entry);

					return;
				} catch {}
			}

			mkdirSync(dirname(lateUsagePath), { recursive: true, mode: 0o700 });
			appendFileSync(lateUsagePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
			writeNotice(`Cache refresh usage saved to ${lateUsagePath}\n`);
		},
		close() {
			closed = true;
		},
	};
}
