import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type {
	EntryRenderer,
	ExtensionAPI,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { resolveSessionArtifactPath } from "../../src/artifact-storage.ts";
import { loadNativeCacheSupport } from "../../src/runtime/cache-warming-runtime.ts";
import {
	createCacheWarmUsageRecorder,
	registerCacheWarmUsageRenderer,
} from "../../src/runtime/cache-warming-usage.ts";
import type { DelegatedWarmUsage } from "../../src/runtime/delegated-cache-warmer.ts";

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

test("supplemental usage is persisted outside context and rendered visibly", () => {
	let renderer: EntryRenderer<DelegatedWarmUsage> | undefined;
	const entries: Array<{ type: string; data: DelegatedWarmUsage }> = [];
	const statuses: Array<string | undefined> = [];
	// SAFETY: The recorder/renderer use only these Pi boundary methods.
	const pi = {
		getSettings: () => ({ showCacheMissNotices: true }),
		appendEntry: (type: string, data: DelegatedWarmUsage) =>
			entries.push({ type, data }),
		registerEntryRenderer: (
			_type: string,
			render: EntryRenderer<DelegatedWarmUsage>,
		) => {
			renderer = render;
		},
	} as unknown as ExtensionAPI;
	// SAFETY: Only identity, cwd and the two UI methods are read by accounting.
	const ctx = {
		cwd: tmpdir(),
		sessionManager: { getSessionId: () => "usage-fixture" },
		hasUI: true,
		ui: {
			setStatus: (_key: string, value: string | undefined) =>
				statuses.push(value),
			notify: () => {},
		},
	} as unknown as ExtensionContext;
	registerCacheWarmUsageRenderer(pi, native);
	const recorder = createCacheWarmUsageRecorder(pi, ctx);
	recorder.record(usage);
	assert.deepEqual(entries, [
		{ type: "subagent_cache_warm_usage", data: usage },
	]);
	assert.ok(renderer);
	// SAFETY: The renderer only calls fg; this identity theme removes ANSI styling.
	const theme = { fg: (_name: string, text: string) => text } as Parameters<
		typeof renderer
	>[2];
	const component = renderer(
		{
			type: "custom",
			customType: entries[0].type,
			data: usage,
			id: "entry",
			parentId: null,
			timestamp: new Date(0).toISOString(),
		},
		{ expanded: false },
		theme,
	);
	assert.ok(
		component?.render(200).join("\n").includes("Cache warmed: $0.100025"),
	);
	assert.deepEqual(statuses, [], "there must be no custom success footer");
	recorder.close();
	assert.deepEqual(statuses, []);
});

test("a late response stays with its original session and is visible on resume", (t) => {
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
		notices.push(String(line));
		return true;
	});
	// SAFETY: appendEntry must not be used after this recorder closes.
	const pi = {
		appendEntry: () => assert.fail("late usage entered a replacement session"),
	} as unknown as ExtensionAPI;
	// SAFETY: These are the accounting interface's only context dependencies.
	const ctx = {
		cwd: dir,
		sessionManager: { getSessionId: () => "original-parent" },
		hasUI: true,
		ui: {
			setStatus: () => {},
			notify: (message: string) => notices.push(message),
		},
	} as unknown as ExtensionContext;
	const recorder = createCacheWarmUsageRecorder(pi, ctx);
	recorder.close();
	recorder.record({ ...usage, cancelled: true });
	const path = resolveSessionArtifactPath(
		dir,
		"original-parent",
		"late-cache-warming-usage.jsonl",
	);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		...usage,
		cancelled: true,
	});
	assert.ok(notices.some((notice) => notice.includes(path)));
	const resumed = createCacheWarmUsageRecorder(pi, ctx);
	assert.ok(notices.at(-1)?.includes("earlier shutdown"));
	resumed.close();
});

test("the notice uses Pi's formatter, ThemedText, dim color, padding and theme invalidation", () => {
	let renderer: EntryRenderer<DelegatedWarmUsage> | undefined;
	// SAFETY: Only renderer registration and the native settings snapshot are used.
	const pi = {
		getSettings: () => ({ showCacheMissNotices: true }),
		registerEntryRenderer: (
			_type: string,
			render: EntryRenderer<DelegatedWarmUsage>,
		) => {
			renderer = render;
		},
	} as unknown as ExtensionAPI;
	registerCacheWarmUsageRenderer(pi, native);
	assert.ok(renderer);
	let color = 90;
	// SAFETY: Both native and extension notices only request fg("dim", text).
	const theme = {
		fg: (name: string, text: string) => {
			assert.equal(name, "dim");
			return `\x1b[38;2;${color};0;0m${text}\x1b[39m`;
		},
	} as Parameters<typeof renderer>[2];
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
		const actual = renderer(entry, { expanded: false }, theme);
		assert.ok(
			actual instanceof native.ThemedText,
			"use the imported component, not a lookalike",
		);
		const reference = new native.ThemedText(
			() => theme.fg("dim", `Cache warmed: $${expected}`),
			1,
			0,
		);
		for (const width of [22, 80])
			assert.deepEqual(actual.render(width), reference.render(width));
		color = 120;
		actual.invalidate();
		reference.invalidate();
		assert.deepEqual(actual.render(80), reference.render(80));
		assert.ok(actual.render(80).join("\n").includes("38;2;120;0;0"));
		color = 90;
	}
});

test("notice visibility follows Pi's preference and never reports failed or cancelled attempts as warmed", () => {
	let renderer: EntryRenderer<DelegatedWarmUsage> | undefined;
	let enabled: boolean | undefined;
	// SAFETY: This boundary only registers and renders an entry with a settings snapshot.
	const pi = {
		getSettings: () => ({ showCacheMissNotices: enabled }),
		registerEntryRenderer: (
			_type: string,
			render: EntryRenderer<DelegatedWarmUsage>,
		) => {
			renderer = render;
		},
	} as unknown as ExtensionAPI;
	registerCacheWarmUsageRenderer(pi, native);
	assert.ok(renderer);
	// SAFETY: fg is the only theme method used by this notice.
	const theme = { fg: (_name: string, text: string) => text } as Parameters<
		typeof renderer
	>[2];
	const entry = {
		type: "custom" as const,
		customType: "subagent_cache_warm_usage",
		data: usage,
		id: "entry",
		parentId: null,
		timestamp: new Date(0).toISOString(),
	};
	assert.equal(
		renderer(entry, { expanded: false }, theme),
		undefined,
		"native default is hidden",
	);
	enabled = true;
	assert.ok(renderer(entry, { expanded: false }, theme));
	enabled = false;
	assert.equal(renderer(entry, { expanded: false }, theme), undefined);
	enabled = true;
	assert.equal(
		renderer(
			{ ...entry, data: { ...usage, cancelled: true } },
			{ expanded: false },
			theme,
		),
		undefined,
	);
	assert.equal(
		renderer(
			{ ...entry, data: { ...usage, failed: true } },
			{ expanded: false },
			theme,
		),
		undefined,
	);
});
