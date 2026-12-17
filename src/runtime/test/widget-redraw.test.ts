import { appendFileSync, mkdirSync, renameSync, utimesSync, writeFileSync } from "node:fs";
import { SubagentWidgetManager } from "../widget.ts";
import type { RunningSubagent } from "../../types.ts";
import { assert, createTestDir, describe, it, join, waitUntil } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { rendererTheme } from "../../../test/support/theme.ts";
import { FixtureTui } from "../../../test/support/tui-stub.ts";
import type { Component, TuiMouseEvent } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../../test/tools/overlay-harness.ts";
import { expandedPanels } from "../../../test/support/expanded-panels.ts";

const T0 = 1_800_000_000_000;

function reply(text: string, totalTokens: number) {
	return JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "text", text }], usage: { totalTokens } },
	});
}

function callEntry(name: string) {
	return JSON.stringify({
		type: "message",
		message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name }] },
	});
}

function child(sessionFile: string, startTime = Date.now()) {
	const running: RunningSubagent = {
		id: "child-redraw",
		name: "Redraw",
		agent: "worker",
		task: "Watch the widget",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		startTime,
		sessionFile,
	};

	return running;
}

function shown(ui: ReturnType<typeof recordingUi>) {
	return ui.widgets.filter((entry) => entry.key === "subagent-status");
}

const tuis = new WeakMap<object, FixtureTui>();

const panels = new WeakMap<object, Component>();

function lastText(ui: ReturnType<typeof recordingUi>) {
	const content = shown(ui).at(-1)?.content;

	// WARNING: the panel styles each part of a line on its own, so its text is read without the escapes, also in RPC's text lines.
	if (content === undefined) return String(content);

	if (Array.isArray(content)) return String(content.map(stripAnsi));

	if (!panels.has(content)) {
		const tui = new FixtureTui(120);
		panels.set(content, content(tui, rendererTheme()));
		tuis.set(content, tui);
	}

	return (panels.get(content)?.render(120) ?? []).map(stripAnsi).join("\n");
}

function renderRequests(ui: ReturnType<typeof recordingUi>) {
	const content = shown(ui).at(-1)?.content;

	return content === undefined || Array.isArray(content) ? 0 : (tuis.get(content)?.renderRequests ?? 0);
}

function bound(agents: RunningSubagent[]) {
	const ui = recordingUi({ theme: rendererTheme() });
	const widget = new SubagentWidgetManager(() => [...agents], expandedPanels());
	widget.attachContext(extensionContext({ ui }));

	return { ui, widget };
}

void describe("the status widget redraws only when its text changes", () => {
	// WARNING: Pi moves a widget to the end of its list on each setWidget, so a panel set again on each tick swaps places with the jobs panel.
	void it("sets its panel once and redraws it in place at the next time label change and not before, with no interval", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const { ui, widget } = bound([child(file, T0 - 10_000)]);
		widget.startRefresh();

		try {
			assert.equal(shown(ui).length, 1, "the first update sets the panel");
			assert.match(lastText(ui), /1 running · 10s/);

			t.mock.timers.tick(499);
			assert.equal(renderRequests(ui), 0, "nothing is drawn while every label reads the same");

			t.mock.timers.tick(1);
			assert.equal(renderRequests(ui), 1, "the label change draws once");
			assert.match(lastText(ui), /1 running · 11s/);

			t.mock.timers.tick(1000);
			assert.equal(renderRequests(ui), 2);
			assert.match(lastText(ui), /1 running · 12s/);
			assert.equal(shown(ui).length, 1, "every redraw keeps the panel Pi holds, and so its place");
		} finally {
			widget.reset();
		}

		t.mock.timers.tick(10_000);
		assert.equal(renderRequests(ui), 2, "reset stops the label timer");
	});

	// WARNING: Pi's RPC mode forwards only text lines and clears, and drops a component factory without a word.
	void it("sends its lines as text in RPC mode, again on each label change, and clears with no lines", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const agents = [child(file, T0 - 10_000)];
		const ui = recordingUi({ theme: rendererTheme() });
		const widget = new SubagentWidgetManager(() => [...agents], expandedPanels());
		widget.attachContext(extensionContext({ ui, mode: "rpc" }));
		widget.startRefresh();

		try {
			t.mock.timers.tick(500);
			const sent = shown(ui).map((entry) => entry.content);

			assert.equal(sent.length, 2);
			assert.ok(
				sent.every((content) => Array.isArray(content)),
				"every update is text lines",
			);
			assert.match(lastText(ui), /1 running · 11s/);
			agents.length = 0;
			widget.update();
			assert.equal(shown(ui).at(-1)?.content, undefined, "no agent clears the widget");
		} finally {
			widget.reset();
		}
	});

	void it("skips the redraw when an update renders the same lines", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const { ui, widget } = bound([child(file, T0)]);

		try {
			assert.match(lastText(ui), /1 running/);
			widget.update();
			widget.startRefresh();
			widget.update();
			assert.equal(shown(ui).length, 1);
			assert.equal(renderRequests(ui), 0);
		} finally {
			widget.reset();
		}
	});

	void it("clears the widget once when the last child leaves, and then runs no timer", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const agents = [child(file, T0)];
		const { ui, widget } = bound(agents);

		agents.length = 0;
		widget.update();
		widget.update();
		assert.equal(shown(ui).at(-1)?.content, undefined, "drained agents clear the widget");
		const atDrain = shown(ui).length;

		t.mock.timers.tick(10_000);
		assert.equal(shown(ui).length, atDrain, "no draw after the drain");
		assert.equal(atDrain, 2, "one draw, one clear");
	});

	void it("redraws when the transcript changes, through a watch on the child's session folder", async (t) => {
		const intervals = t.mock.method(globalThis, "setInterval");
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const { ui, widget } = bound([child(file)]);

		try {
			appendFileSync(file, `${callEntry("bash")}\n`);
			await waitUntil(() => /running command…/.test(lastText(ui)), "the widget shows the new step", 5000);
			assert.equal(intervals.mock.callCount(), 0, "no interval runs");
		} finally {
			widget.reset();
		}
	});

	void it("follows a session folder made after the launch", async () => {
		const dir = join(createTestDir(), "later");
		const file = join(dir, "child.jsonl");
		const { ui, widget } = bound([child(file)]);

		try {
			assert.match(lastText(ui), /starting…/);
			mkdirSync(dir);
			writeFileSync(file, `${callEntry("read")}\n`);
			await waitUntil(() => /reading…/.test(lastText(ui)), "the widget shows the first step", 5000);
		} finally {
			widget.reset();
		}
	});

	void it("follows a session folder that was renamed away and made again", async () => {
		const dir = join(createTestDir(), "session");
		mkdirSync(dir);
		const file = join(dir, "child.jsonl");
		writeFileSync(file, `${reply("old", 10)}\n`);
		const { ui, widget } = bound([child(file)]);

		try {
			assert.match(lastText(ui), /old/);
			renameSync(dir, `${dir}-old`);
			mkdirSync(dir);
			writeFileSync(file, `${reply("new", 10)}\n`);
			await waitUntil(() => /new/.test(lastText(ui)), "the widget shows the reply in the new folder", 5000);
		} finally {
			widget.reset();
		}
	});

	void it("follows a session folder whose parent folder was renamed away and made again, by the next label redraw", async () => {
		const root = join(createTestDir(), "run");
		const dir = join(root, "session");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "child.jsonl");
		writeFileSync(file, `${reply("old", 10)}\n`);
		const { ui, widget } = bound([child(file)]);

		try {
			assert.match(lastText(ui), /old/);
			renameSync(root, `${root}-old`);
			mkdirSync(dir, { recursive: true });
			writeFileSync(file, `${reply("new", 10)}\n`);
			await waitUntil(() => /new/.test(lastText(ui)), "the widget shows the reply in the new folder", 5000);
		} finally {
			widget.reset();
		}
	});
});

function reader(file: string) {
	const running = child(file);
	const widget = new SubagentWidgetManager(() => [running], expandedPanels());

	return { running, refresh: () => widget.refreshRunningSubagentStateForTest(running) };
}

void describe("the status widget reads only what a transcript appended", () => {
	void it("reads the whole transcript again when it was rewritten in place to the same or a larger size", () => {
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("first", 11)}\n`);
		const { running, refresh } = reader(file);
		refresh();
		assert.equal(running.totalTokens, 11);

		writeFileSync(file, `${reply("first", 99)}\n${reply("second", 5)}\n`);
		refresh();
		assert.equal(running.totalTokens, 104, "the rewritten first reply counts as rewritten, not as it was");
		assert.equal(running.messageCount, 2);
		assert.equal(running.lastAssistantText, "second");
	});

	void it("reads the whole transcript again when it changed without growing, also when only its middle changed", () => {
		const file = join(createTestDir(), "child.jsonl");

		const pad = JSON.stringify({
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "x".repeat(6000) }] },
		});

		const body = (text: string) => `${pad}\n${reply(text, 1)}\n${pad}\n`;
		writeFileSync(file, body("old"));
		utimesSync(file, 100, 100);

		const { running, refresh } = reader(file);
		refresh();
		assert.equal(running.lastAssistantText, "old");

		writeFileSync(file, body("new"));
		utimesSync(file, 200, 200);
		refresh();
		assert.equal(running.lastAssistantText, "new", "a same-size rewrite with a new mtime is read again");
		assert.equal(running.messageCount, 3);

		appendFileSync(file, `${reply("later", 1)}\n`);
		refresh();
		assert.equal(running.lastAssistantText, "later");
		assert.equal(running.messageCount, 4);
	});

	void it("follows later appends after a rewrite that moved the line ends between two reads", () => {
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("old", 1)}\n`);
		const { running, refresh } = reader(file);
		refresh();

		writeFileSync(file, `${reply("replacement that is longer", 1)}\n`);
		appendFileSync(file, `${reply("another reply", 1)}\n`);
		refresh();
		appendFileSync(file, `${reply("later", 1)}\n`);
		refresh();
		assert.equal(running.lastAssistantText, "later");
		assert.equal(running.messageCount, 3);
	});

	void it("skips a malformed line as Pi does and keeps folding the lines after it", () => {
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("first", 11)}\n{torn\n`);
		const { running, refresh } = reader(file);
		refresh();
		assert.equal(running.lastAssistantText, "first");

		appendFileSync(file, `${reply("second", 5)}\n`);
		refresh();
		assert.equal(running.lastAssistantText, "second");
		assert.equal(running.totalTokens, 16);
	});

	void it("counts a line once its newline is written", () => {
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("first", 11)}\n`);
		const { running, refresh } = reader(file);
		refresh();

		const torn = reply("second", 5);
		appendFileSync(file, torn.slice(0, 20));
		refresh();
		assert.equal(running.messageCount, 1, "a torn line waits");

		appendFileSync(file, `${torn.slice(20)}\n`);
		refresh();
		assert.equal(running.messageCount, 2);
		assert.equal(running.totalTokens, 16);
	});

	void it("starts over when the transcript shrinks or is replaced", () => {
		const dir = createTestDir();
		const file = join(dir, "child.jsonl");
		writeFileSync(file, `${reply("first", 11)}\n${reply("second", 5)}\n`);
		const { running, refresh } = reader(file);
		refresh();
		assert.equal(running.totalTokens, 16);

		writeFileSync(file, `${reply("only", 7)}\n`);
		refresh();
		assert.equal(running.totalTokens, 7, "a shorter file is read from its start");

		const replacement = join(dir, "replacement.jsonl");
		writeFileSync(replacement, `${reply("new", 3)}\n${reply("newer", 4)}\n`);
		renameSync(replacement, file);
		refresh();
		assert.equal(running.totalTokens, 7, "a replaced file is read from its start");
		assert.equal(running.lastAssistantText, "newer");
	});
});

function leftClick(y: number, x = 2) {
	return {
		type: "click",
		button: "left",
		x,
		y,
		screenX: x,
		screenY: 30 + y,
		width: 120,
		height: 4,
		shift: false,
		alt: false,
		ctrl: false,
	} satisfies TuiMouseEvent;
}

function panelOf(ui: ReturnType<typeof recordingUi>) {
	lastText(ui);
	const content = shown(ui).at(-1)?.content;
	const panel = content === undefined || Array.isArray(content) ? undefined : panels.get(content);
	assert.ok(panel, "the panel is a component");

	return panel;
}

void describe("the Agents panel collapses to its header", () => {
	void it("collapses and expands in place on a click on the header's [-] or [+] mark, and keeps the header's time running while collapsed", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: T0 });
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const ui = recordingUi({ theme: rendererTheme() });
		const collapse = expandedPanels();
		const widget = new SubagentWidgetManager(() => [child(file, T0 - 10_000)], collapse);
		widget.attachContext(extensionContext({ ui }));

		try {
			const panel = panelOf(ui);
			const expanded = lastText(ui);

			assert.equal(expanded.split("\n").length, 4, "the header and the agent's three rows");
			const mark = () => Math.max(stripAnsi(lastText(ui)).indexOf("[-]"), stripAnsi(lastText(ui)).indexOf("[+]"));

			assert.ok(stripAnsi(expanded).split("\n")[0]?.trimEnd().endsWith(" [-]"), "an expanded header ends with [-]");
			assert.equal(panel.handleMouse?.(leftClick(1)), undefined, "a click on an agent row is not handled");
			assert.equal(
				panel.handleMouse?.(leftClick(0)),
				undefined,
				"a click on the header's text, off its mark, is not handled",
			);
			assert.equal(collapse.isCollapsed("agents"), false);

			assert.deepEqual(panel.handleMouse?.(leftClick(0, mark() + 1)), { handled: true });
			assert.equal(lastText(ui).trimEnd(), " ● Agents · 1 running · 10s [+]");

			t.mock.timers.tick(500);
			assert.equal(lastText(ui).trimEnd(), " ● Agents · 1 running · 11s [+]", "the time runs on while collapsed");

			panel.handleMouse?.(leftClick(0, mark()));
			assert.equal(lastText(ui).split("\n").length, 4, "expanded again");
			assert.equal(shown(ui).length, 1, "no second setWidget, so the panel keeps its place");
		} finally {
			widget.reset();
		}
	});

	void it("sends only the header line in RPC mode while collapsed", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: T0 });
		const file = join(createTestDir(), "child.jsonl");
		writeFileSync(file, `${reply("working", 10)}\n`);
		const ui = recordingUi({ theme: rendererTheme() });
		const collapse = expandedPanels();
		collapse.toggle("agents", ui);
		const widget = new SubagentWidgetManager(() => [child(file, T0 - 10_000)], collapse);
		widget.attachContext(extensionContext({ ui, mode: "rpc" }));

		try {
			assert.equal(stripAnsi(lastText(ui)), "● Agents · 1 running · 10s [+]");
		} finally {
			widget.reset();
		}
	});
	void it("keeps the whole [+] mark on a narrow terminal and cuts the header before it", (t) => {
		t.mock.timers.enable({ apis: ["Date"], now: T0 });
		const collapse = expandedPanels();

		collapse.toggle("agents", recordingUi());

		const widget = new SubagentWidgetManager(
			() => [child(join(createTestDir(), "none.jsonl"), T0 - 760_000)],
			collapse,
		);

		const header = "● Agents · 1 running · 12m 40s";
		const tag = " [+]";
		const lineWidth = 30 - 4;

		assert.deepEqual(widget.renderForTest(30), [`${header.slice(0, lineWidth - tag.length - 1)}…${tag}`]);
		assert.deepEqual(widget.renderForTest(header.length + tag.length + 4), [header + tag]);
	});
});
