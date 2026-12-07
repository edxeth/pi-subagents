import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as fc from "fast-check";
import { stripVTControlCharacters } from "node:util";
import { type ExtensionAPI, InteractiveMode, SessionManager, Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Spacer } from "@earendil-works/pi-tui";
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

class UsageSettingsApi extends ExtensionRecorder {
	private readonly showWarmingNotices: () => boolean | undefined;

	constructor(showWarmingNotices: () => boolean | undefined) {
		super();
		this.showWarmingNotices = showWarmingNotices;
	}

	override getSettings() {
		const shown = this.showWarmingNotices();

		const result: ReturnType<ExtensionAPI["getSettings"]> =
			shown === undefined
				? super.getSettings()
				: { ...super.getSettings(), notices: { cacheWarming: shown, cacheMisses: !shown } };

		return result;
	}
}

class ClosedSessionApi extends ExtensionRecorder {
	override appendEntry() {
		assert.fail("late usage entered a replacement session");
	}
}

function visibleLines(lines: readonly string[]) {
	return lines.map((line) => stripVTControlCharacters(line).trimEnd());
}

class CountingTheme extends Theme {
	color = 90;

	constructor() {
		super(RENDERER_THEME_FOREGROUND, RENDERER_THEME_BACKGROUND, "truecolor");
	}

	override fg(name: Parameters<Theme["fg"]>[0], text: string) {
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
	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => undefined,
	);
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
	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => undefined,
	);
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

void test("supplemental usage is persisted outside context, and an older session's entry still renders visibly", () => {
	const pi = new UsageSettingsApi(() => true);
	const statuses: Array<string | undefined> = [];

	const ctx = extensionContext({
		cwd: tmpdir(),
		hasUI: true,
		ui: recordingUi({ setStatus: (_key, value) => statuses.push(value), notify: () => {} }),
	});

	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => undefined,
	);
	const recorder = createCacheWarmUsageRecorder(pi, ctx);
	recorder.record(usage);
	assert.deepEqual(pi.appendedUsage, [
		{ kind: "cache_warm", provider: usage.provider, model: usage.model, usage: usage.usage },
	]);
	assert.deepEqual(pi.appendedEntries, [], "Pi draws the notice; a custom entry would draw a second line");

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

void test("each billed warm is one Pi usage entry: a successful one as cache_warm, a cancelled one without a notice", () => {
	const pi = new UsageSettingsApi(() => true);
	const recorder = createCacheWarmUsageRecorder(pi, extensionContext({ cwd: tmpdir() }));

	recorder.record(usage);
	recorder.record({ ...usage, cancelled: true });
	recorder.record({ ...usage, failed: true });
	recorder.record(zeroUsage);
	recorder.close();

	assert.deepEqual(
		pi.appendedUsage.map(({ kind, usage: { cost } }) => [kind, cost.total]),
		[
			["cache_warm", usage.usage.cost.total],
			["cache_warm_cancelled", usage.usage.cost.total],
		],
	);
	assert.deepEqual(
		pi.appendedEntries,
		[
			{ customType: "subagent_cache_warm_usage", data: { ...usage, failed: true } },
			{ customType: "subagent_cache_warm_usage", data: zeroUsage },
		],
		"a failed refresh and one without token usage keep today's entry and notice, as Pi counts neither",
	);
});

type UsageEntry = ReturnType<SessionManager["appendUsage"]>;

interface PiChatState {
	settingsManager: { getNotices(): { cacheWarming: boolean } };
	chatContainer: { children: Component[]; addChild(child: Component): void };
}

void test("Pi draws one line for back-to-back delegated and plain Pi warms, and its own line for a Pi warm an extension forced", () => {
	const pi = new UsageSettingsApi(() => true);
	const recorder = createCacheWarmUsageRecorder(pi, extensionContext({ cwd: tmpdir() }));
	recorder.record(usage);
	recorder.close();
	const [delegatedRecord] = pi.appendedUsage;
	assert.ok(delegatedRecord);
	const session = SessionManager.inMemory();

	const delegated = () =>
		session.appendUsage(
			delegatedRecord.kind,
			delegatedRecord.provider,
			delegatedRecord.model,
			delegatedRecord.usage,
			delegatedRecord.note,
		);

	const piWarm = (note?: string) => session.appendUsage("cache_warm", usage.provider, usage.model, usage.usage, note);

	// oxlint-disable-next-line anti-slop/no-reflect-get -- Pi's notice merge is a private method of its chat; the test runs Pi's own code, not a copy.
	const addCacheWarmingUsage: (this: PiChatState, entry: UsageEntry) => void = Reflect.get(
		InteractiveMode.prototype,
		"addCacheWarmingUsage",
	);

	function noticeLines(entries: UsageEntry[]) {
		const children: Component[] = [];
		const chat = { children, addChild: (child: Component) => children.push(child) };

		const mode: PiChatState = {
			settingsManager: { getNotices: () => ({ cacheWarming: true }) },
			chatContainer: chat,
		};

		for (const entry of entries) addCacheWarmingUsage.call(mode, entry);

		return children.filter((child) => !(child instanceof Spacer)).length;
	}

	assert.equal(noticeLines([piWarm(), delegated(), delegated()]), 1);
	assert.equal(noticeLines([delegated(), piWarm()]), 1);
	assert.equal(noticeLines([piWarm("extension override"), delegated()]), 2);
});

void test("on Pi before 1.8.0, without appendUsage, every warm stays a custom entry outside the totals", () => {
	const piBefore18 = new ExtensionRecorder();
	const pi = { appendEntry: piBefore18.appendEntry.bind(piBefore18) };
	const appended = piBefore18.appendedEntries;

	const recorder = createCacheWarmUsageRecorder(pi, extensionContext({ cwd: tmpdir() }));

	recorder.record(usage);
	recorder.record({ ...usage, cancelled: true });
	recorder.close();

	assert.deepEqual(appended, [
		{ customType: "subagent_cache_warm_usage", data: usage },
		{ customType: "subagent_cache_warm_usage", data: { ...usage, cancelled: true } },
	]);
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

	const pi = new ClosedSessionApi();

	const ctx = extensionContext({
		cwd: dir,
		hasUI: true,
		ui: recordingUi({ notify: (message: string) => notices.push(message) }),
	});

	const sessionId = ctx.sessionManager.getSessionId();

	const recorder = createCacheWarmUsageRecorder(pi, ctx, (line) => notices.push(line));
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

void test("the notice shows Pi's formatted cost on one dim padded line and repaints after a theme change", () => {
	const pi = new UsageSettingsApi(() => true);

	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => undefined,
	);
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

	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => undefined,
	);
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

type ChatStep =
	| { kind: "warm"; cents: number }
	| {
			kind:
				| "cancelled warm"
				| "no-usage warm"
				| "native warm"
				| "shown message"
				| "hidden message"
				| "label"
				| "state"
				| "card";
	  };

function liveChat() {
	const session = SessionManager.inMemory();
	session.appendCustomMessageEntry("prompt", "start", false);
	const pi = new UsageSettingsApi(() => true);

	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => ({ getBranch: () => session.getBranch(), rendersCustomType: (customType) => customType === "card" }),
	);
	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);
	const theme = rendererTheme();
	const lines: Component[] = [];

	function render(id: string) {
		const entry = session.getEntry(id);

		if (entry?.type !== "custom" || entry.customType !== "subagent_cache_warm_usage") return;
		const line = renderer?.(entry, { expanded: false, ...RENDER_KEY_HINTS }, theme);

		if (line) lines.push(line);
	}

	function warm(data: DelegatedWarmUsage) {
		render(session.appendCustomEntry("subagent_cache_warm_usage", data));
	}

	function append(step: ChatStep) {
		switch (step.kind) {
			case "warm":
				warm({ ...usage, usage: { ...usage.usage, cost: { ...usage.usage.cost, total: step.cents / 100 } } });
				break;
			case "cancelled warm":
				warm({ ...usage, cancelled: true });
				break;
			case "no-usage warm":
				warm(zeroUsage);
				break;
			case "native warm":
				session.appendUsage("cache_warm", "offline", "fixture", usage.usage);
				break;
			case "shown message":
			case "hidden message":
				session.appendCustomMessageEntry("subagent_result", "done", step.kind === "shown message");
				break;
			case "label":
				session.appendLabelChange(session.getLeafId() ?? "", "mark");
				break;
			case "state":
			case "card":
				session.appendCustomEntry(step.kind, {});
				break;
		}
	}

	const text = () => lines.map((line) => visibleLines(line.render(200)).join("\n").trim());

	return { session, append, text, render, lines };
}

function expectedLines(steps: readonly ChatStep[]) {
	const lines: string[] = [];
	let run: number | undefined;

	for (const step of steps) {
		if (step.kind === "warm") {
			run = (run ?? 0) + step.cents / 100;
			continue;
		}

		if (
			step.kind === "cancelled warm" ||
			step.kind === "hidden message" ||
			step.kind === "label" ||
			step.kind === "state"
		)
			continue;

		if (run !== undefined) lines.push(native.formatCacheWarmingUsage(run));
		run = undefined;

		if (step.kind === "no-usage warm")
			lines.push("Cache refresh returned no token usage. Cache status and cost are unknown.");
	}

	if (run !== undefined) lines.push(native.formatCacheWarmingUsage(run));

	return lines;
}

void test("back-to-back delegated warms show one line whose total grows with each warm", () => {
	const chat = liveChat();

	chat.append({ kind: "warm", cents: 10 });
	assert.deepEqual(chat.text(), ["Cache warmed: $0.100"]);
	chat.append({ kind: "warm", cents: 5 });
	chat.append({ kind: "label" });
	chat.append({ kind: "warm", cents: 7 });
	assert.deepEqual(chat.text(), ["Cache warmed: $0.220"]);
	chat.append({ kind: "shown message" });
	chat.append({ kind: "warm", cents: 3 });
	assert.deepEqual(chat.text(), ["Cache warmed: $0.220", "Cache warmed: $0.030"]);
});

const chatStep: fc.Arbitrary<ChatStep> = fc.oneof(
	fc.record({ kind: fc.constant("warm" as const), cents: fc.integer({ min: 0, max: 50 }) }),
	fc.record({
		kind: fc.constantFrom(
			"cancelled warm" as const,
			"no-usage warm" as const,
			"native warm" as const,
			"shown message" as const,
			"hidden message" as const,
			"label" as const,
			"state" as const,
			"card" as const,
		),
	}),
);

void test("live and resumed rendering each show one line per run of back-to-back warms with the run's total", () => {
	fc.assert(
		fc.property(fc.array(chatStep, { maxLength: 30 }), (steps) => {
			const chat = liveChat();

			for (const step of steps) chat.append(step);
			assert.deepEqual(chat.text(), expectedLines(steps), "live");

			chat.lines.length = 0;

			for (const entry of chat.session.getBranch()) chat.render(entry.id);
			assert.deepEqual(chat.text(), expectedLines(steps), "re-rendered");
		}),
	);
});

void test("without a readable session each warm keeps its own line", () => {
	const pi = new UsageSettingsApi(() => true);

	registerCacheWarmUsageRenderer(
		pi,
		() => native,
		() => ({
			getBranch: () => assert.fail("a replaced session's context throws"),
			rendersCustomType: () => false,
		}),
	);
	const renderer = pi.entryRenderers.get("subagent_cache_warm_usage");
	assert.ok(renderer);

	const lines = ["first", "second"].map((id, index) =>
		renderer(
			{
				type: "custom",
				customType: "subagent_cache_warm_usage",
				data: usage,
				id,
				parentId: index ? "first" : null,
				timestamp: new Date(0).toISOString(),
			},
			{ expanded: false, ...RENDER_KEY_HINTS },
			rendererTheme(),
		),
	);

	assert.deepEqual(
		lines.map((line) =>
			visibleLines(line?.render(200) ?? [])
				.join("")
				.trim(),
		),
		["Cache warmed: $0.100025", "Cache warmed: $0.100025"],
	);
});
