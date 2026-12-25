import { readFileSync, writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { KEYBINDING_DEFAULTS } from "../../keybindings/extension-keybindings.ts";
import { PANEL_DEFAULTS } from "../../panel/panel-collapse.ts";
import { installSettingsDefaults } from "../settings-defaults.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";

const ACTIONS = ["agents.list.toggle", "agents.panel.toggle", "jobs.list.toggle", "jobs.panel.toggle"] as const;

const keyValue = fc.oneof(fc.string({ maxLength: 12 }), fc.array(fc.string({ maxLength: 12 }), { maxLength: 3 }));

const operatorKeys = fc.dictionary(fc.constantFrom<string>(...ACTIONS, "bogus"), keyValue, { maxKeys: 5 });

const operatorPanels = fc.dictionary(fc.constantFrom("agents", "jobs", "other"), fc.jsonValue({ maxDepth: 1 }), {
	maxKeys: 3,
});

const otherSettings = fc.dictionary(
	fc.string({ maxLength: 8 }).filter((name) => !["keybindings", "panels", "__proto__"].includes(name)),
	fc.jsonValue({ maxDepth: 2 }),
	{ maxKeys: 4 },
);

function startTuiSession(dir: string) {
	const recorder = new ExtensionRecorder();

	process.env.PI_CODING_AGENT_DIR = dir;
	installSettingsDefaults(recorder.api, [KEYBINDING_DEFAULTS, PANEL_DEFAULTS]);
	recorder.emit(
		{ type: "session_start", reason: "startup" },
		extensionContext({ hasUI: true, mode: "tui", ui: recordingUi() }),
	);
}

void describe("defaults written into pi-subagents.json (properties)", () => {
	void it("keeps every value the operator wrote and every other setting, lists every action and panel, and changes nothing on the next start", () => {
		fc.assert(
			fc.property(
				otherSettings,
				fc.option(operatorKeys, { nil: undefined }),
				fc.option(operatorPanels, { nil: undefined }),
				(rest, keybindings, panels) => {
					const dir = createTestDir();
					const file = join(dir, "pi-subagents.json");
					const before = JSON.parse(JSON.stringify({ ...rest, keybindings, panels }));

					writeFileSync(file, JSON.stringify(before));
					startTuiSession(dir);
					const once = readFileSync(file, "utf8");
					const after = JSON.parse(once);

					for (const [name, value] of Object.entries(before)) {
						if (name !== "keybindings" && name !== "panels") assert.deepEqual(after[name], value, name);
					}

					for (const [action, value] of Object.entries(before.keybindings ?? {})) {
						assert.deepEqual(after.keybindings[action], value, action);
					}

					for (const [panel, value] of Object.entries(before.panels ?? {})) {
						assert.deepEqual(after.panels[panel], value, panel);
					}

					for (const action of ACTIONS) assert.ok(Object.hasOwn(after.keybindings, action), action);

					for (const panel of ["agents", "jobs"]) assert.ok(after.panels[panel] !== undefined, panel);

					startTuiSession(dir);
					assert.equal(readFileSync(file, "utf8"), once, "a second start writes nothing");
				},
			),
			{ numRuns: 60 },
		);
	});
});
