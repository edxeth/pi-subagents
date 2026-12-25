import { readFileSync, writeFileSync } from "node:fs";
import { createPanelCollapse, installPanelCollapse } from "../panel-collapse.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

function settingsFile(dir: string) {
	return join(dir, "pi-subagents.json");
}

function collapseIn(agentDir: string) {
	process.env.PI_CODING_AGENT_DIR = agentDir;

	return createPanelCollapse();
}

function readSettings(dir: string) {
	return JSON.parse(readFileSync(settingsFile(dir), "utf8"));
}

void describe("panel collapse state in pi-subagents.json", () => {
	void it("reads a missing key as collapsed, the default, and saves a toggle beside the keys already in the file", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		writeFileSync(settingsFile(dir), JSON.stringify({ orchestratorDefault: true, other: { kept: [1, 2] } }));
		const collapse = collapseIn(dir);

		collapse.load("agents");
		collapse.load("jobs");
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

		collapseIn(dir).toggle("agents", ui);
		const restarted = collapseIn(dir);

		restarted.load("agents");
		restarted.load("jobs");
		assert.equal(restarted.isCollapsed("agents"), false);
		assert.equal(restarted.isCollapsed("jobs"), true);
		assert.deepEqual(readSettings(dir), { panels: { agents: "expanded" } });
	});

	void it("keeps a malformed file as it is without a notice, keeps the state in memory, and says when a toggle cannot be saved", () => {
		const dir = createTestDir();
		const ui = recordingUi();
		const broken = '{"orchestratorDefault": true,';
		writeFileSync(settingsFile(dir), broken);
		const collapse = collapseIn(dir);

		collapse.load("agents");
		collapse.load("jobs");
		assert.equal(collapse.isCollapsed("agents"), true, "the default");

		const result = collapse.toggle("jobs", ui);

		assert.deepEqual(result, { collapsed: false, shown: false });
		assert.equal(collapse.isCollapsed("jobs"), false, "the toggle holds in memory");
		assert.equal(readFileSync(settingsFile(dir), "utf8"), broken, "the file is not overwritten");
		assert.equal(ui.notifications.length, 1, "only the failed save is said");
		assert.match(
			ui.notifications[0]?.message ?? "",
			/^\[pi-subagents\] Could not save the panel collapse state: Could not read /,
		);
		assert.equal(ui.notifications[0]?.type, "error");

		collapse.load("jobs");
		assert.equal(collapse.isCollapsed("jobs"), false, "a later load keeps the state in memory");
	});

	void it("shows a panel whose value is neither word collapsed, the default", () => {
		const dir = createTestDir();
		writeFileSync(settingsFile(dir), JSON.stringify({ panels: { agents: true, jobs: "expanded" } }));
		const collapse = collapseIn(dir);

		collapse.load("agents");
		collapse.load("jobs");
		assert.equal(collapse.isCollapsed("agents"), true);
		assert.equal(collapse.isCollapsed("jobs"), false);
	});

	void it("shows both panels collapsed for a panels value that is not an object, null included, and never replaces it on a toggle", () => {
		for (const value of ["expanded", null, [], 1, true]) {
			const dir = createTestDir();
			const ui = recordingUi();
			const content = JSON.stringify({ panels: value });

			writeFileSync(settingsFile(dir), content);
			const collapse = collapseIn(dir);

			collapse.load("agents");
			collapse.load("jobs");
			assert.equal(collapse.isCollapsed("agents"), true, content);
			assert.equal(collapse.isCollapsed("jobs"), true, content);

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
		const collapse = collapseIn(dir);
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
		const collapse = collapseIn(dir);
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
