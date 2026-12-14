import { readFileSync, writeFileSync } from "node:fs";
import { createPanelCollapse, installPanelCollapse } from "../panel-collapse.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { matchesKey } from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";

type InputListener = Parameters<ExtensionUIContext["onTerminalInput"]>[0];

function listeningUi() {
	const listeners = new Set<InputListener>();

	const ui = recordingUi({
		onTerminalInput: (listener) => {
			listeners.add(listener);

			return () => {
				listeners.delete(listener);
			};
		},
	});

	const press = (data: string) => [...listeners].flatMap((listener) => listener(data) ?? []);

	return { ui, listeners, press };
}

function settingsFile(dir: string) {
	return join(dir, "pi-subagents.json");
}

function readSettings(dir: string) {
	return JSON.parse(readFileSync(settingsFile(dir), "utf8"));
}

void describe("panel collapse state in pi-subagents.json", () => {
	void it("reads a missing key as expanded, and saves a toggle beside the keys already in the file", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		writeFileSync(settingsFile(dir), JSON.stringify({ orchestratorDefault: true, other: { kept: [1, 2] } }));
		const collapse = createPanelCollapse(() => dir);

		collapse.load("agents", ui);
		collapse.load("jobs", ui);
		assert.equal(collapse.isCollapsed("agents"), false);
		assert.equal(collapse.isCollapsed("jobs"), false);

		collapse.toggle("jobs", ui);
		assert.deepEqual(readSettings(dir), {
			orchestratorDefault: true,
			other: { kept: [1, 2] },
			jobsWidgetCollapsed: true,
		});
		collapse.toggle("agents", ui);
		collapse.toggle("jobs", ui);
		assert.deepEqual(readSettings(dir), {
			orchestratorDefault: true,
			other: { kept: [1, 2] },
			jobsWidgetCollapsed: false,
			agentsWidgetCollapsed: true,
		});
		assert.deepEqual(ui.notifications, []);
	});

	void it("loads the saved choice in a new process, and creates the file when there was none", () => {
		const dir = join(createTestDir(), "agent");
		const ui = recordingUi();

		createPanelCollapse(() => dir).toggle("agents", ui);
		const restarted = createPanelCollapse(() => dir);

		restarted.load("agents", ui);
		restarted.load("jobs", ui);
		assert.equal(restarted.isCollapsed("agents"), true);
		assert.equal(restarted.isCollapsed("jobs"), false);
		assert.deepEqual(readSettings(dir), { agentsWidgetCollapsed: true });
	});

	void it("keeps a malformed file as it is, reports it once, and keeps the state in memory", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		const broken = '{"orchestratorDefault": true,';
		writeFileSync(settingsFile(dir), broken);
		const collapse = createPanelCollapse(() => dir);

		collapse.load("agents", ui);
		collapse.load("jobs", ui);
		assert.equal(ui.notifications.length, 1, "one report for both panels");
		assert.match(
			ui.notifications[0]?.message ?? "",
			/^\[pi-subagents\] Could not load the panel collapse state: Could not read .*pi-subagents\.json: /,
		);
		assert.equal(ui.notifications[0]?.type, "error");

		const result = collapse.toggle("jobs", ui);

		assert.deepEqual(result, { collapsed: true, shown: false });
		assert.equal(collapse.isCollapsed("jobs"), true, "the toggle holds in memory");
		assert.equal(readFileSync(settingsFile(dir), "utf8"), broken, "the file is not overwritten");
		assert.match(
			ui.notifications[1]?.message ?? "",
			/^\[pi-subagents\] Could not save the panel collapse state: Could not read /,
		);

		collapse.load("jobs", ui);
		assert.equal(collapse.isCollapsed("jobs"), true, "a later load keeps the state in memory");
	});

	void it("reports a key that is not a boolean and shows that panel expanded", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		writeFileSync(settingsFile(dir), JSON.stringify({ agentsWidgetCollapsed: "yes", jobsWidgetCollapsed: true }));
		const collapse = createPanelCollapse(() => dir);

		collapse.load("agents", ui);
		collapse.load("jobs", ui);
		assert.equal(collapse.isCollapsed("agents"), false);
		assert.equal(collapse.isCollapsed("jobs"), true);
		assert.equal(ui.notifications.length, 1);
		assert.match(
			ui.notifications[0]?.message ?? "",
			/agentsWidgetCollapsed must be a boolean; the Agents panel is expanded/,
		);
	});

	void it("toggles each panel from its own shortcut, and notifies only while that panel is off screen", async () => {
		const dir = createTestDir();
		const recorder = new ExtensionRecorder();
		const collapse = createPanelCollapse(() => dir);
		const ui = recordingUi();
		const ctx = extensionContext({ ui });
		let agentsOnScreen = false;

		installPanelCollapse(recorder.api, "agents", collapse);
		installPanelCollapse(recorder.api, "jobs", collapse);
		collapse.watch("agents", () => agentsOnScreen);

		await recorder.shortcuts.get("alt+shift+j")?.handler(ctx);
		assert.equal(collapse.isCollapsed("jobs"), true);
		assert.equal(collapse.isCollapsed("agents"), false);
		assert.deepEqual(readSettings(dir), { jobsWidgetCollapsed: true });
		assert.equal(ui.notifications.length, 1, "the Jobs panel is off screen");
		assert.equal(ui.notifications[0]?.type, "info");

		agentsOnScreen = true;
		await recorder.shortcuts.get("alt+shift+s")?.handler(ctx);
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.equal(ui.notifications.length, 1, "no notice while the Agents panel is on screen");
	});

	void it("reads the saved state at session start and redraws the panel when it changed", async () => {
		const dir = createTestDir();
		const recorder = new ExtensionRecorder();
		const collapse = createPanelCollapse(() => dir);
		let redraws = 0;
		writeFileSync(settingsFile(dir), JSON.stringify({ agentsWidgetCollapsed: true }));
		installPanelCollapse(recorder.api, "agents", collapse);
		collapse.watch("agents", () => {
			redraws++;

			return true;
		});

		recorder.emit({ type: "session_start", reason: "reload" }, extensionContext());
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.equal(redraws, 1);
	});
	void it("toggles each panel from the legacy ESC + capital letter bytes, which Pi's key matcher does not take for the shortcut, and consumes them", () => {
		const dir = createTestDir();
		const recorder = new ExtensionRecorder();
		const collapse = createPanelCollapse(() => dir);
		const { ui, listeners, press } = listeningUi();

		installPanelCollapse(recorder.api, "agents", collapse);
		installPanelCollapse(recorder.api, "jobs", collapse);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ ui }));
		assert.equal(matchesKey("\x1bS", "alt+shift+s"), false, "the registered shortcut alone misses this encoding");

		assert.deepEqual(press("\x1bS"), [{ consume: true }]);
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.equal(collapse.isCollapsed("jobs"), false);
		assert.deepEqual(press("\x1bJ"), [{ consume: true }]);
		assert.equal(collapse.isCollapsed("jobs"), true);
		assert.deepEqual(readSettings(dir), { agentsWidgetCollapsed: true, jobsWidgetCollapsed: true });
		assert.equal(ui.notifications.length, 2, "off screen: the same notice as the shortcut");

		assert.deepEqual(press("\x1bs"), [], "Alt+S stays with its own shortcut");
		assert.deepEqual(press("S"), []);

		recorder.emit({ type: "session_start", reason: "reload" }, extensionContext({ ui }));
		assert.equal(listeners.size, 2, "a new session start replaces the listeners");
		recorder.emit({ type: "session_shutdown", reason: "quit" }, extensionContext({ ui }));
		assert.equal(listeners.size, 0, "shutdown removes them");
	});

	void it("leaves the enhanced encodings to the registered shortcuts, so one key press toggles once", async () => {
		const dir = createTestDir();
		const recorder = new ExtensionRecorder();
		const collapse = createPanelCollapse(() => dir);
		const { ui, press } = listeningUi();

		installPanelCollapse(recorder.api, "agents", collapse);
		installPanelCollapse(recorder.api, "jobs", collapse);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ ui }));
		const ctx = extensionContext({ ui });

		const pressOnce = async (panel: "agents" | "jobs", data: string) => {
			const before = collapse.isCollapsed(panel);
			const shortcut = [...recorder.shortcuts.keys()].find((key) => matchesKey(data, key));

			assert.deepEqual(press(data), [], "the input listener lets it pass");
			assert.ok(shortcut, `a registered shortcut matches ${JSON.stringify(data)}`);
			await recorder.shortcuts.get(shortcut)?.handler(ctx);
			assert.equal(collapse.isCollapsed(panel), !before, "toggled once");
		};

		await pressOnce("agents", "\x1b[115;4u");
		await pressOnce("agents", "\x1b[27;4;115~");
		await pressOnce("jobs", "\x1b[106;4u");
		await pressOnce("jobs", "\x1b[27;4;106~");
	});

	void it("listens for no terminal input outside the TUI", () => {
		const recorder = new ExtensionRecorder();
		const { ui, listeners } = listeningUi();

		installPanelCollapse(
			recorder.api,
			"agents",
			createPanelCollapse(() => createTestDir()),
		);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ ui, mode: "rpc" }));
		assert.equal(listeners.size, 0);
	});
});
