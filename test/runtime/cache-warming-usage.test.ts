import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { stripVTControlCharacters } from "node:util";
import { type ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import { resolveSessionArtifactPath } from "../../src/artifact-storage.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";
import { createCacheWarmUsageRecorder, registerCacheWarmUsageRenderer } from "../../src/runtime/cache-warming-usage.ts";
import type { DelegatedWarmUsage } from "../../src/runtime/delegated-cache-warmer.ts";
// oxlint-disable-next-line import/no-unassigned-import -- side-effect-only: the test baseline (environment reset)
import "../support/index.ts";
import { extensionContext, recordingUi } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import {
	RENDERER_THEME_BACKGROUND,
	RENDERER_THEME_FOREGROUND,
	RENDER_KEY_HINTS,
	rendererTheme,
} from "../support/theme.ts";

/** A recorder whose `getSettings` answers the toggled notice preference. */
class UsageSettingsApi extends ExtensionRecorder {
	private readonly showCacheMissNotices: () => boolean | undefined;

	constructor(showCacheMissNotices: () => boolean | undefined) {
		super();
		this.showCacheMissNotices = showCacheMissNotices;
	}

	override getSettings(): ReturnType<ExtensionAPI["getSettings"]> {
		return { ...super.getSettings(), showCacheMissNotices: this.showCacheMissNotices() };
	}
}

/** A recorder whose `appendEntry` refuses to enter a replacement session. */
class ClosedSessionApi extends ExtensionRecorder {
	override appendEntry(): void {
		assert.fail("late usage entered a replacement session");
	}
}

/** The rendered lines as the terminal shows them: escape sequences removed, trailing fill trimmed. */
function visibleLines(lines: string[]): string[] {
	return lines.map((line) => stripVTControlCharacters(line).trimEnd());
}

/** A theme whose `fg` injects the current probe color so invalidation is observable. */
class CountingTheme extends Theme {
	color = 90;

	constructor() {
		super(RENDERER_THEME_FOREGROUND, RENDERER_THEME_BACKGROUND, "truecolor");
	}

	override fg(name: Parameters<Theme["fg"]>[0], text: string): string {
		assert.equal(name, "dim");

		return `\x1b[38;2;${this.color};0;0m${text}\x1b[39m`;
	}
}

const compatibility = loadNativeCacheSupport();

assert.ok(compatibility.kind === "supported");

const native = compatibility.native;

const usage: DelegatedWarmUsage = {
	provider: "offline",
	model: "fixture",
	requestStartedAt: 0,
	attemptedAt: 270_000,
	cancelled: false,
	usage: {
		input: 0,
		output: 1,
		cacheRead: 200_000,
		cacheWrite: 0,
		totalTokens: 200_001,
		cost: {
			input: 0,
			output: 0.000025,
			cacheRead: 0.1,
			cacheWrite: 0,
			total: 0.100025,
		},
	},
};

const zeroUsage: DelegatedWarmUsage = {
	...usage,
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

void test("persisted all-zero usage reports unknown cache status and cost without changing accounting", () => {
	const pi = new UsageSettingsApi(() => true);
	registerCacheWarmUsageRenderer(pi, () => native);
	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);
	const theme = rendererTheme();
	const recorder = createCacheWarmUsageRecorder(pi, extensionContext({ cwd: tmpdir() }));

	for (const data of [zeroUsage, { ...zeroUsage, usage: { ...zeroUsage.usage, reasoning: 0 } }]) {
		recorder.record(data);

		const component = renderer(
			{
				type: "custom",
				customType: "subagent_cache_warm_usage",
				data,
				id: "historical-zero-usage",
				parentId: null,
				timestamp: new Date(0).toISOString(),
			},
			{ expanded: false, ...RENDER_KEY_HINTS },
			theme,
		);

		assert.ok(component);

		const text = visibleLines(component.render(200)).join("\n");
		assert.match(text, /Cache status and cost are unknown/);
		assert.doesNotMatch(text, /Cache warmed/);
		assert.deepEqual(pi.appendedEntries.at(-1), { customType: "subagent_cache_warm_usage", data });
	}

	recorder.close();
});

void test("any reported token counter preserves native success formatting even with zero cost", () => {
	const pi = new UsageSettingsApi(() => true);
	registerCacheWarmUsageRenderer(pi, () => native);
	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);
	const theme = rendererTheme();
	const expected = new native.ThemedText(() => theme.fg("dim", "Cache warmed: $0.000"), 1, 0);

	for (const counter of ["input", "output", "cacheRead", "cacheWrite", "reasoning", "totalTokens"] as const) {
		const component = renderer(
			{
				type: "custom",
				customType: "subagent_cache_warm_usage",
				data: { ...zeroUsage, usage: { ...zeroUsage.usage, [counter]: 1 } },
				id: counter,
				parentId: null,
				timestamp: new Date(0).toISOString(),
			},
			{ expanded: false, ...RENDER_KEY_HINTS },
			theme,
		);

		assert.ok(component);
		assert.deepEqual(component.render(200), expected.render(200), counter);
	}
});

void test("supplemental usage is persisted outside context and rendered visibly", () => {
	const pi = new UsageSettingsApi(() => true);
	const statuses: Array<string | undefined> = [];

	const ctx = extensionContext({
		cwd: tmpdir(),
		hasUI: true,
		ui: recordingUi({ setStatus: (_key, value) => statuses.push(value), notify: () => {} }),
	});

	registerCacheWarmUsageRenderer(pi, () => native);
	const recorder = createCacheWarmUsageRecorder(pi, ctx);
	recorder.record(usage);
	assert.deepEqual(pi.appendedEntries, [{ customType: "subagent_cache_warm_usage", data: usage }]);

	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);

	const component = renderer(
		{
			type: "custom",
			customType: "subagent_cache_warm_usage",
			data: usage,
			id: "entry",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		},
		{ expanded: false, ...RENDER_KEY_HINTS },
		rendererTheme(),
	);

	assert.ok(component?.render(200).join("\n").includes("Cache warmed: $0.100025"));
	assert.deepEqual(statuses, [], "there must be no custom success footer");
	recorder.close();
	assert.deepEqual(statuses, []);
});

void test("a late response stays with its original session and is visible on resume", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-cache-usage-"));
	const previous = process.env.PI_ARTIFACT_PROJECT_ROOT;
	process.env.PI_ARTIFACT_PROJECT_ROOT = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
		else process.env.PI_ARTIFACT_PROJECT_ROOT = previous;
		rmSync(dir, { recursive: true, force: true });
	});
	const notices: string[] = [];
	t.mock.method(process.stderr, "write", (line: string) => {
		notices.push(line);

		return true;
	});

	const pi = new ClosedSessionApi();

	const ctx = extensionContext({
		cwd: dir,
		hasUI: true,
		ui: recordingUi({ notify: (message: string) => notices.push(message) }),
	});

	const sessionId = ctx.sessionManager.getSessionId();

	const recorder = createCacheWarmUsageRecorder(pi, ctx);
	recorder.close();
	recorder.record({ ...usage, cancelled: true });

	const path = resolveSessionArtifactPath(dir, sessionId, "late-cache-warming-usage.jsonl");

	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		...usage,
		cancelled: true,
	});
	assert.ok(notices.some((notice) => notice.includes(path)));
	const resumed = createCacheWarmUsageRecorder(pi, ctx);
	assert.ok(notices.at(-1)?.includes("earlier shutdown"));
	resumed.close();
});

// Matches Pi's own cache-warming notice: one dim line "Cache warmed: $<cost>", one column of padding, repainted on a theme change.
void test("the notice shows Pi's formatted cost on one dim padded line and repaints after a theme change", () => {
	const pi = new UsageSettingsApi(() => true);

	registerCacheWarmUsageRenderer(pi, () => native);
	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);
	const theme = new CountingTheme();

	for (const [cost, expected] of [
		[0, "0.000"],
		[0.01, "0.010"],
		[1.2, "1.200"],
		[0.1234567, "0.123457"],
	] as const) {
		const data = {
			...usage,
			usage: { ...usage.usage, cost: { ...usage.usage.cost, total: cost } },
		};

		const entry = {
			type: "custom" as const,
			customType: "subagent_cache_warm_usage",
			data,
			id: "entry",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		};

		const actual = renderer(entry, { expanded: false, ...RENDER_KEY_HINTS }, theme);
		assert.ok(actual);

		assert.deepEqual(visibleLines(actual.render(80)), [` Cache warmed: $${expected}`]);
		assert.ok(actual.render(80).join("\n").includes("\x1b[38;2;90;0;0mCache warmed"), "the notice is dim");
		theme.color = 120;
		actual.invalidate();
		assert.ok(actual.render(80).join("\n").includes("\x1b[38;2;120;0;0mCache warmed"), "a theme change repaints it");
		theme.color = 90;
	}
});

void test("notice visibility follows Pi's preference and never reports failed or cancelled attempts as warmed", () => {
	let enabled: boolean | undefined;
	const pi = new UsageSettingsApi(() => enabled);

	registerCacheWarmUsageRenderer(pi, () => native);
	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);
	const theme = rendererTheme();

	for (const data of [usage, zeroUsage]) {
		const entry = {
			type: "custom" as const,
			customType: "subagent_cache_warm_usage",
			data,
			id: "entry",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		};

		assert.equal(
			renderer(entry, { expanded: false, ...RENDER_KEY_HINTS }, theme),
			undefined,
			"native default is hidden",
		);
		enabled = true;
		assert.ok(renderer(entry, { expanded: false, ...RENDER_KEY_HINTS }, theme));
		enabled = false;
		assert.equal(renderer(entry, { expanded: false, ...RENDER_KEY_HINTS }, theme), undefined);
		enabled = true;
		assert.equal(
			renderer({ ...entry, data: { ...data, cancelled: true } }, { expanded: false, ...RENDER_KEY_HINTS }, theme),
			undefined,
		);
		assert.equal(
			renderer({ ...entry, data: { ...data, failed: true } }, { expanded: false, ...RENDER_KEY_HINTS }, theme),
			undefined,
		);
		enabled = undefined;
	}
});
