import { type Component, visibleWidth, type TuiMouseEvent } from "@earendil-works/pi-tui";
import { expandedPanels } from "../../../test/support/expanded-panels.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { assert, createTestDir, describe, FixtureTui, it, join } from "../../../test/support/index.ts";
import { stripAnsi } from "../../../test/support/overlay-harness.ts";
import { widgetOver } from "../../../test/support/panel-lines.ts";
import { rendererTheme } from "../../../test/support/theme.ts";
import type { RunningSubagent } from "../../types.ts";

function agent(id: string, name: string) {
	return {
		id,
		name,
		agent: "worker",
		task: "Check the login form",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: Date.now(),
		sessionFile: join(createTestDir(), `${id}.jsonl`),
	} satisfies RunningSubagent;
}

function mouse(type: "press" | "click", x: number, y: number) {
	return {
		type,
		button: "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width: 80,
		height: 8,
		shift: false,
		alt: false,
		ctrl: false,
	} satisfies TuiMouseEvent;
}

// WARNING: Pi sends a press first and a click only on release at the same cell.
function tap(panel: Pick<Component, "handleMouse">, x: number, y: number) {
	panel.handleMouse?.(mouse("press", x, y));

	return panel.handleMouse?.(mouse("click", x, y));
}

function mounted(ui: ReturnType<typeof recordingUi>, tui: FixtureTui) {
	const content = ui.widgets.at(-1)?.content;

	assert.ok(content !== undefined && !Array.isArray(content), "the panel is a component");

	return content(tui, rendererTheme());
}

function agentsPanel(t: { after(run: () => void): void }, mode: "fullscreen" | "regular", stopped: string[] = []) {
	const ui = recordingUi({ theme: rendererTheme() });

	const widget = widgetOver(
		() => [agent("a-1", "auth-builder"), agent("a-2", "docs-scout-with-a-rather-long-name")],
		expandedPanels(),
	);

	widget.openStopWith((_ctx, { id }) => stopped.push(id));
	widget.attachContext(extensionContext({ ui }));
	t.after(() => widget.reset());

	return mounted(ui, new FixtureTui(80, 24, mode));
}

const PHONE_COLUMNS = 44;

void describe("the [x] of a panel row", () => {
	void it("ends each agent's first row in one column, whole on a phone-sized terminal and a wide one", (t) => {
		const panel = agentsPanel(t, "fullscreen");

		for (const width of [PHONE_COLUMNS, 80, 200]) {
			const lines = panel.render(width).map(stripAnsi);
			const marked = lines.filter((line) => line.trimEnd().endsWith("[x]"));

			assert.equal(marked.length, 2, lines.join("\n"));
			assert.ok(marked.every((line) => visibleWidth(line.trimEnd()) === width - 1));
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
			assert.equal(lines.length, 7, "no row wraps");
		}
	});

	void it("opens the stop of the clicked agent, also from the cell beside the mark, and nothing from the rest of the row", (t) => {
		const stopped: string[] = [];
		const panel = agentsPanel(t, "fullscreen", stopped);
		const lines = panel.render(80).map(stripAnsi);
		const row = lines.findIndex((line) => line.includes("docs-scout"));
		const at = lines[row]?.indexOf("[x]") ?? -1;

		assert.equal(tap(panel, 8, row), undefined);
		assert.equal(tap(panel, at, row + 1), undefined, "a row without a mark");
		assert.deepEqual(stopped, []);
		assert.deepEqual(tap(panel, at - 1, row), { handled: true });
		assert.deepEqual(tap(panel, at + 3, row), { handled: true });
		assert.deepEqual(stopped, ["a-2", "a-2"]);
	});

	void it("opens the stop of the agent on screen while the next frame waits to be drawn, and nothing when that frame lands during the click", (t) => {
		const ui = recordingUi({ theme: rendererTheme() });
		const agents = [agent("a-1", "alpha"), agent("a-2", "bravo")];
		const widget = widgetOver(() => agents, expandedPanels());
		const stopped: string[] = [];

		widget.openStopWith((_ctx, { id }) => stopped.push(id));
		widget.attachContext(extensionContext({ ui }));
		t.after(() => widget.reset());
		const panel = mounted(ui, new FixtureTui(44, 24, "fullscreen"));
		const at = stripAnsi(panel.render(44)[1] ?? "").indexOf("[x]");

		agents.shift();
		widget.update();
		tap(panel, at, 1);
		assert.deepEqual(stopped, ["a-1"]);

		agents.unshift(agent("a-3", "charlie"));
		widget.update();
		panel.render(44);
		panel.handleMouse?.(mouse("press", at, 1));
		agents.shift();
		widget.update();
		panel.render(44);
		assert.equal(panel.handleMouse?.(mouse("click", at, 1)), undefined);
		assert.deepEqual(stopped, ["a-1"]);

		panel.handleMouse?.(mouse("press", at, 1));
		agents[0] = agent("a-2", "a later run with the same id");
		widget.update();
		panel.render(44);
		assert.equal(panel.handleMouse?.(mouse("click", at, 1)), undefined);
		assert.deepEqual(stopped, ["a-1"]);
	});

	void it("is not drawn in Pi's regular mode, which sends no clicks", (t) => {
		assert.doesNotMatch(agentsPanel(t, "regular").render(80).join("\n"), /\[x\]/);
	});
});
