import { writeFileSync } from "node:fs";
import { loadKeybindings, parseKeybindings, shortcutLabel } from "../extension-keybindings.ts";
import { createPanelCollapse, installPanelCollapse } from "../panel-collapse.ts";
import { jobWidgetLines } from "../job-widget.ts";
import { SubagentWidgetManager } from "../widget.ts";
import type { RunningSubagent } from "../../types.ts";
import type { JsonValue } from "../../session/session-json.ts";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	it,
	join,
	usePrivateAgentDir,
} from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { resetSubagentStateForTest, subagentsExtension } from "../../../test/support/project.ts";
import { SubagentsExtensionHost } from "../../../test/support/subagents-extension-host.ts";

usePrivateAgentDir({ withAgent: true });

const ALT = process.platform === "darwin" ? "Option" : "Alt";

const plainTheme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

const DEFAULTS = {
	"subagents.overlay": ["alt+s"],
	"jobs.overlay": ["alt+j"],
	"agentsPanel.toggle": ["alt+shift+s"],
	"jobsPanel.toggle": ["alt+shift+j"],
};

function writeKeybindings(keybindings: JsonValue) {
	const dir = process.env.PI_CODING_AGENT_DIR ?? "";
	writeFileSync(join(dir, "pi-subagents.json"), JSON.stringify({ keybindings }));

	return dir;
}

function agent(id: string) {
	const running: RunningSubagent = {
		id,
		name: id,
		agent: "worker",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		blocking: false,
		async: true,
		startTime: Date.now(),
		sessionFile: join(createTestDir(), `${id}.jsonl`),
	};

	return running;
}

function overflowRows() {
	const now = Date.now();

	const jobs = ["j-1", "j-2", "j-3"].map((id) => ({
		id,
		state: "running" as const,
		startedAt: now,
		command: "sleep 9",
		cwd: "/w",
		logPath: "/w/x",
		logCuts: 0,
	}));

	const agents = ["a1", "a2", "a3", "a4"].map(agent);

	return {
		jobs: jobWidgetLines(plainTheme, jobs, now, 120).at(-1),
		agents: new SubagentWidgetManager(() => agents).renderForTest(140).at(-1),
	};
}

void describe("configurable keybindings in pi-subagents.json", () => {
	afterEach(() => {
		loadKeybindings(createTestDir());
		resetSubagentStateForTest();
	});

	void it("keeps the defaults for a missing object or action, and takes a key, a list and an empty list", () => {
		assert.deepEqual(parseKeybindings(undefined, "f"), { bindings: DEFAULTS, issues: [] });
		assert.deepEqual(parseKeybindings({}, "f"), { bindings: DEFAULTS, issues: [] });

		const parsed = parseKeybindings(
			{
				"jobsPanel.toggle": "alt+shift+b",
				"subagents.overlay": ["ctrl+shift+a", "f5", "Shift+Alt+X"],
				"jobs.overlay": [],
			},
			"f",
		);

		assert.deepEqual(parsed.issues, []);
		assert.deepEqual(parsed.bindings, {
			"subagents.overlay": ["ctrl+shift+a", "f5", "Shift+Alt+X"],
			"jobs.overlay": [],
			"agentsPanel.toggle": ["alt+shift+s"],
			"jobsPanel.toggle": ["alt+shift+b"],
		});
	});

	void it("reports an invalid key, a wrong type, an unknown action and a non-object, and keeps the default of each affected action", () => {
		const parsed = parseKeybindings(
			{
				"jobs.overlay": "alt+shift+jj",
				"subagents.overlay": 5,
				"jobsPanel.toggle": ["alt+b", 3],
				"panel.hide": "alt+h",
				"agentsPanel.toggle": "hyper+s",
			},
			"f",
		);

		assert.deepEqual(parsed.bindings, DEFAULTS);
		assert.equal(parsed.issues.length, 5, parsed.issues.join("\n"));
		assert.match(parsed.issues.join("\n"), /"alt\+shift\+jj", which is not a key/);
		assert.match(parsed.issues.join("\n"), /unknown action "panel\.hide"/);
		assert.match(
			parsed.issues.join("\n"),
			/subagents\.overlay must be a key or a list of keys; subagents\.overlay uses its default alt\+s/,
		);
		assert.deepEqual(parseKeybindings(["alt+x"], "f").bindings, DEFAULTS);
		assert.match(parseKeybindings("alt+x", "f").issues[0] ?? "", /keybindings must be an object/);
		assert.equal(parseKeybindings({ "jobs.overlay": "ctrl+alt+ctrl+x" }, "f").issues.length, 1, "a repeated modifier");
	});

	void it("gives a key two actions hold to neither, also when written in another order, and reports it", () => {
		const parsed = parseKeybindings(
			{ "jobsPanel.toggle": ["shift+alt+s", "alt+shift+b"], "jobs.overlay": ["alt+j", "alt+j"] },
			"f",
		);

		assert.deepEqual(parsed.bindings["agentsPanel.toggle"], []);
		assert.deepEqual(parsed.bindings["jobsPanel.toggle"], ["alt+shift+b"]);
		assert.deepEqual(parsed.bindings["jobs.overlay"], ["alt+j"], "one action naming a key twice is no conflict");
		assert.deepEqual(parsed.issues, [
			"f: keybindings binds shift+alt+s to both agentsPanel.toggle and jobsPanel.toggle; neither uses it",
		]);
	});

	void it("registers the configured keys and none for a turned-off action, and reports a bad entry once at session start", async () => {
		writeKeybindings({
			"jobsPanel.toggle": "alt+shift+b",
			"jobs.overlay": [],
			"subagents.overlay": ["alt+s", "f6"],
			bogus: "x",
		});
		const cwd = createTestDir();
		const before = process.cwd();
		const host = new SubagentsExtensionHost();
		const ui = recordingUi();

		process.chdir(cwd);

		try {
			subagentsExtension(host.api);
			assert.deepEqual([...host.shortcuts.keys()], ["alt+shift+s", "alt+shift+b", "alt+s", "f6"]);
			await host.emitAndCollect(
				{ type: "session_start", reason: "startup" },
				extensionContext({ cwd, hasUI: false, ui }),
			);
			await host.emitAndCollect(
				{ type: "session_start", reason: "reload" },
				extensionContext({ cwd, hasUI: false, ui }),
			);
			assert.deepEqual(
				ui.notifications.filter((note) => note.message.includes("bogus")).length,
				1,
				ui.notifications.map((note) => note.message).join("\n"),
			);
			await host.shutdownSession(extensionContext({ cwd, hasUI: false, ui }));
		} finally {
			process.chdir(before);
		}
	});

	void it("names the first configured key in the overflow rows, and the command when the key is turned off", () => {
		assert.deepEqual(overflowRows(), {
			jobs: "... (+1 more job — Alt+J to show all)".replace("Alt", ALT),
			agents: "... (+2 more subagents — Alt+S to show all)".replace("Alt", ALT),
		});
		loadKeybindings(writeKeybindings({ "jobs.overlay": ["ctrl+shift+b", "alt+j"], "subagents.overlay": [] }));
		assert.equal(shortcutLabel("jobs.overlay"), "Ctrl+Shift+B");
		assert.deepEqual(overflowRows(), {
			jobs: "... (+1 more job — Ctrl+Shift+B to show all)",
			agents: "... (+2 more subagents — /subagents to show all)",
		});
	});

	void it("follows a rebound Alt+Shift key in the legacy fallback and ignores the old one", () => {
		loadKeybindings(writeKeybindings({ "jobsPanel.toggle": "alt+shift+b" }));
		const recorder = new ExtensionRecorder();
		const collapse = createPanelCollapse(() => createTestDir());
		const listeners: Array<Parameters<ExtensionUIContext["onTerminalInput"]>[0]> = [];
		const ui = recordingUi({ onTerminalInput: (listener) => (listeners.push(listener), () => {}) });

		installPanelCollapse(recorder.api, "jobs", collapse);
		recorder.emit({ type: "session_start", reason: "startup" }, extensionContext({ ui }));
		assert.deepEqual([...recorder.shortcuts.keys()], ["alt+shift+b"]);
		assert.equal(listeners[0]?.("\x1bJ"), undefined, "the old key does nothing");
		assert.equal(collapse.isCollapsed("jobs"), false);
		assert.deepEqual(listeners[0]?.("\x1bB"), { consume: true });
		assert.equal(collapse.isCollapsed("jobs"), true);
	});
});
