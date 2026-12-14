import { readFileSync, writeFileSync } from "node:fs";
import { createPanelCollapse, installPanelCollapse } from "../panel-collapse.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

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
});
