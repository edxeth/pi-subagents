import { existsSync, lstatSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { KEYBINDING_DEFAULTS } from "../../keybindings/extension-keybindings.ts";
import { PANEL_DEFAULTS } from "../../panel/panel-collapse.ts";
import { installSettingsDefaults } from "../settings-defaults.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

const ALL_DEFAULTS = {
	keybindings: {
		"agents.list.toggle": "alt+s",
		"agents.panel.toggle": "alt+shift+s",
		"jobs.list.toggle": "ctrl+alt+b",
		"jobs.panel.toggle": "alt+shift+j",
	},
	panels: { agents: "collapsed", jobs: "collapsed" },
};

function start(dir: string, ctx: Parameters<typeof extensionContext>[0] = {}) {
	const recorder = new ExtensionRecorder();
	const ui = recordingUi();

	process.env.PI_CODING_AGENT_DIR = dir;
	installSettingsDefaults(recorder.api, [KEYBINDING_DEFAULTS, PANEL_DEFAULTS]);
	recorder.emit(
		{ type: "session_start", reason: "startup" },
		extensionContext({ hasUI: true, mode: "tui", ui, ...ctx }),
	);

	return ui;
}

function readSettings(dir: string) {
	return JSON.parse(readFileSync(join(dir, "pi-subagents.json"), "utf8"));
}

void describe("defaults written into pi-subagents.json at a top-level TUI session start (README: UI, Keybindings)", () => {
	void it("adds each keybinding action and panel the file leaves out, keeps what the operator wrote and the other keys, and shows no notice", () => {
		const dir = createTestDir();
		const file = join(dir, "pi-subagents.json");

		writeFileSync(
			file,
			JSON.stringify({
				orchestratorDefault: true,
				keybindings: { "jobs.list.toggle": [], "jobs.panel.toggle": "alt+shift+b" },
				panels: { jobs: "expanded" },
			}),
		);
		const ui = start(dir);

		assert.deepEqual(readSettings(dir), {
			orchestratorDefault: true,
			keybindings: {
				"jobs.list.toggle": [],
				"jobs.panel.toggle": "alt+shift+b",
				"agents.list.toggle": "alt+s",
				"agents.panel.toggle": "alt+shift+s",
			},
			panels: { jobs: "expanded", agents: "collapsed" },
		});
		assert.deepEqual(ui.notifications, [], "the defaults are added without a notice");

		const written = readFileSync(file, "utf8");

		assert.deepEqual(start(dir).notifications, [], "nothing left to add");
		assert.equal(readFileSync(file, "utf8"), written);
	});

	void it("creates the file with every default when there is none, the Jobs panel included whether or not its tool is registered", () => {
		const dir = createTestDir();

		start(dir);
		assert.deepEqual(readSettings(dir), ALL_DEFAULTS);
	});

	void it("keeps a keybindings or panels value that is not an object as written and still fills in the other one", () => {
		const keysOff = createTestDir();

		writeFileSync(join(keysOff, "pi-subagents.json"), JSON.stringify({ keybindings: "wrong" }));
		start(keysOff);
		assert.deepEqual(readSettings(keysOff), { keybindings: "wrong", panels: ALL_DEFAULTS.panels });

		const panelsNull = createTestDir();

		writeFileSync(join(panelsNull, "pi-subagents.json"), JSON.stringify({ panels: null }));
		start(panelsNull);
		assert.deepEqual(readSettings(panelsNull), { panels: null, keybindings: ALL_DEFAULTS.keybindings });
	});

	void it("leaves the file alone in a child, without a UI, outside the TUI, and when it is not JSON", () => {
		const cases = [
			{ what: "a child", content: "{}", ctx: {}, child: true },
			{ what: "no UI", content: "{}", ctx: { hasUI: false }, child: false },
			{ what: "RPC mode", content: "{}", ctx: { mode: "rpc" as const }, child: false },
			{ what: "print mode", content: "{}", ctx: { mode: "print" as const }, child: false },
			{ what: "not JSON", content: "{ nope", ctx: {}, child: false },
		];

		for (const { what, content, ctx, child } of cases) {
			const dir = createTestDir();
			const file = join(dir, "pi-subagents.json");

			writeFileSync(file, content);

			if (child) process.env.PI_SUBAGENT_NAME = "defaults-child";

			try {
				assert.deepEqual(start(dir, ctx).notifications, [], what);
			} finally {
				delete process.env.PI_SUBAGENT_NAME;
			}

			assert.equal(readFileSync(file, "utf8"), content, what);
		}

		const none = createTestDir();

		start(none, { hasUI: false });
		assert.equal(existsSync(join(none, "pi-subagents.json")), false, "no file is created outside a top-level TUI");
	});

	void it("writes through a symlinked file to its target and keeps the link, and leaves a link whose target is gone as it is", () => {
		const dir = createTestDir();
		const target = join(createTestDir(), "managed.json");
		const link = join(dir, "pi-subagents.json");

		writeFileSync(target, JSON.stringify({ orchestratorDefault: true }));
		symlinkSync(target, link);
		start(dir);
		assert.equal(lstatSync(link).isSymbolicLink(), true, "the link survives");
		assert.deepEqual(JSON.parse(readFileSync(target, "utf8")), { orchestratorDefault: true, ...ALL_DEFAULTS });

		const danglingDir = createTestDir();
		const dangling = join(danglingDir, "pi-subagents.json");

		symlinkSync(join(createTestDir(), "gone.json"), dangling);
		start(danglingDir);
		assert.equal(lstatSync(dangling).isSymbolicLink(), true, "a dangling link is not replaced");
	});
});
