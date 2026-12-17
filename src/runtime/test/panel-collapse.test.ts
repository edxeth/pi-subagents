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
	void it("reads a missing key as collapsed, the default, and saves a toggle beside the keys already in the file", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		writeFileSync(settingsFile(dir), JSON.stringify({ orchestratorDefault: true, other: { kept: [1, 2] } }));
		const collapse = createPanelCollapse(() => dir);

		collapse.load("agents", ui);
		collapse.load("jobs", ui);
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.equal(collapse.isCollapsed("jobs"), true);
		assert.deepEqual(
			readSettings(dir),
			{ orchestratorDefault: true, other: { kept: [1, 2] } },
			"a plain load writes nothing",
		);

		collapse.toggle("jobs", ui);
		assert.deepEqual(readSettings(dir), {
			orchestratorDefault: true,
			other: { kept: [1, 2] },
			panels: { jobs: "expanded" },
		});
		collapse.toggle("agents", ui);
		collapse.toggle("jobs", ui);
		assert.deepEqual(readSettings(dir), {
			orchestratorDefault: true,
			other: { kept: [1, 2] },
			panels: { jobs: "collapsed", agents: "expanded" },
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
		assert.equal(restarted.isCollapsed("agents"), false);
		assert.equal(restarted.isCollapsed("jobs"), true);
		assert.deepEqual(readSettings(dir), { panels: { agents: "expanded" } });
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

		assert.deepEqual(result, { collapsed: false, shown: false });
		assert.equal(collapse.isCollapsed("jobs"), false, "the toggle holds in memory");
		assert.equal(readFileSync(settingsFile(dir), "utf8"), broken, "the file is not overwritten");
		assert.match(
			ui.notifications[1]?.message ?? "",
			/^\[pi-subagents\] Could not save the panel collapse state: Could not read /,
		);

		collapse.load("jobs", ui);
		assert.equal(collapse.isCollapsed("jobs"), false, "a later load keeps the state in memory");
	});

	void it("reports a panel value that is neither word and shows that panel collapsed, the default", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		writeFileSync(settingsFile(dir), JSON.stringify({ panels: { agents: true, jobs: "expanded" } }));
		const collapse = createPanelCollapse(() => dir);

		collapse.load("agents", ui);
		collapse.load("jobs", ui);
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.equal(collapse.isCollapsed("jobs"), false);
		assert.equal(ui.notifications.length, 1);
		assert.match(
			ui.notifications[0]?.message ?? "",
			/panels\.agents must be "collapsed" or "expanded"; the Agents panel is collapsed/,
		);
	});

	void it("reports a panels value that is not an object, null included, shows both panels collapsed, and never replaces it on a toggle", () => {
		for (const value of ["expanded", null, [], 1, true]) {
			const dir = createTestDir();
			const ui = recordingUi();
			const content = JSON.stringify({ panels: value });

			writeFileSync(settingsFile(dir), content);
			const collapse = createPanelCollapse(() => dir);

			collapse.load("agents", ui);
			collapse.load("jobs", ui);
			assert.equal(collapse.isCollapsed("agents"), true, content);
			assert.equal(collapse.isCollapsed("jobs"), true, content);
			assert.match(ui.notifications[0]?.message ?? "", /panels must be an object/, content);

			collapse.toggle("jobs", ui);
			collapse.toggle("agents", ui);
			assert.equal(collapse.isCollapsed("jobs"), false, "the toggle holds in memory");
			assert.equal(readFileSync(settingsFile(dir), "utf8"), content, "the operator's value stays");
			assert.match(ui.notifications.at(-1)?.message ?? "", /panels is not an object, so it was not changed/);
		}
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
		assert.equal(collapse.isCollapsed("jobs"), false);
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.deepEqual(readSettings(dir), { panels: { jobs: "expanded" } });
		assert.equal(ui.notifications.length, 1, "the Jobs panel is off screen");
		assert.equal(ui.notifications[0]?.type, "info");

		agentsOnScreen = true;
		await recorder.shortcuts.get("alt+shift+s")?.handler(ctx);
		assert.equal(collapse.isCollapsed("agents"), false);
		assert.equal(ui.notifications.length, 1, "no notice while the Agents panel is on screen");
	});

	void it("reads the saved state at session start and redraws the panel when it changed", async () => {
		const dir = createTestDir();
		const recorder = new ExtensionRecorder();
		const collapse = createPanelCollapse(() => dir);
		let redraws = 0;
		writeFileSync(settingsFile(dir), JSON.stringify({ panels: { agents: "expanded" } }));
		installPanelCollapse(recorder.api, "agents", collapse);
		collapse.watch("agents", () => {
			redraws++;

			return true;
		});

		recorder.emit({ type: "session_start", reason: "reload" }, extensionContext());
		assert.equal(collapse.isCollapsed("agents"), false);
		assert.equal(redraws, 1);
	});
});
