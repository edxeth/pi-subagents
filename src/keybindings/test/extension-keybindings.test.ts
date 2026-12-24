import { writeFileSync } from "node:fs";
import { matchesKey, setKittyProtocolActive } from "@earendil-works/pi-tui";
import { loadKeybindings, parseKeybindings, shortcutLabel, setKeyTextPlatform } from "../extension-keybindings.ts";
import { jobWidgetLines } from "../../jobs/overlay/job-widget.ts";
import { SubagentWidgetManager } from "../../panel/widget.ts";
import type { RunningSubagent } from "../../types.ts";
import type { JsonValue } from "../../session/session-json.ts";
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
import { piMatchesKey } from "./pi-key-match.fixture.ts";
import { subagentsExtension } from "../../../test/support/project.ts";
import { SubagentsExtensionHost } from "../../../test/support/subagents-extension-host.ts";
import { expandedPanels } from "../../../test/support/expanded-panels.ts";
import { resetSubagentState } from "../../../test/support/running-subagents.ts";
import { panelLines } from "../../../test/support/panel-lines.ts";

usePrivateAgentDir({ withAgent: true });

setKeyTextPlatform("linux");

const plainTheme = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

const DEFAULTS = {
	"agents.list.toggle": ["alt+s"],
	"jobs.list.toggle": ["ctrl+alt+b"],
	"agents.panel.toggle": ["alt+shift+s"],
	"jobs.panel.toggle": ["alt+shift+j"],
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
		agents: panelLines(new SubagentWidgetManager(() => agents, expandedPanels()), 140).at(-1),
	};
}

void describe("configurable keybindings in pi-subagents.json", () => {
	afterEach(() => {
		loadKeybindings(createTestDir());
		resetSubagentState();
	});

	void it("keeps the defaults for a missing object or action, and takes a key, a list and an empty list", () => {
		assert.deepEqual(parseKeybindings(undefined, "f", []), { bindings: DEFAULTS, issues: [] });
		assert.deepEqual(parseKeybindings({}, "f", []), { bindings: DEFAULTS, issues: [] });

		const parsed = parseKeybindings(
			{
				"jobs.panel.toggle": "alt+shift+b",
				"agents.list.toggle": ["ctrl+shift+a", "f5", "Shift+Alt+X"],
				"jobs.list.toggle": [],
			},
			"f",
			[],
		);

		assert.deepEqual(parsed.issues, []);
		assert.deepEqual(parsed.bindings, {
			"agents.list.toggle": ["ctrl+shift+a", "f5", "alt+shift+x"],
			"jobs.list.toggle": [],
			"agents.panel.toggle": ["alt+shift+s"],
			"jobs.panel.toggle": ["alt+shift+b"],
		});
	});

	void it("reports an invalid key, a wrong type, an unknown action and a non-object, and keeps the default of each affected action", () => {
		const parsed = parseKeybindings(
			{
				"jobs.list.toggle": "alt+shift+jj",
				"agents.list.toggle": 5,
				"jobs.panel.toggle": ["alt+b", 3],
				"panel.hide": "alt+h",
				"agents.panel.toggle": "hyper+s",
			},
			"f",
			[],
		);

		assert.deepEqual(parsed.bindings, DEFAULTS);
		assert.equal(parsed.issues.length, 5, parsed.issues.join("\n"));
		assert.match(parsed.issues.join("\n"), /"alt\+shift\+jj", which is not a key/);
		assert.match(parsed.issues.join("\n"), /unknown action "panel\.hide"/);
		assert.match(
			parsed.issues.join("\n"),
			/agents\.list\.toggle must be a key or a list of keys; agents\.list\.toggle uses its default alt\+s/,
		);
		assert.deepEqual(parseKeybindings(["alt+x"], "f", []).bindings, DEFAULTS);
		assert.match(parseKeybindings("alt+x", "f", []).issues[0] ?? "", /keybindings must be an object/);
		assert.equal(
			parseKeybindings({ "jobs.list.toggle": "ctrl+alt+ctrl+x" }, "f", []).issues.length,
			1,
			"a repeated modifier",
		);
	});

	void it("gives a key two actions hold to neither, also when written in another order, and reports it", () => {
		const parsed = parseKeybindings(
			{ "jobs.panel.toggle": ["shift+alt+s", "alt+shift+b"], "jobs.list.toggle": ["alt+j", "alt+j"] },
			"f",
			[],
		);

		assert.deepEqual(parsed.bindings["agents.panel.toggle"], []);
		assert.deepEqual(parsed.bindings["jobs.panel.toggle"], ["alt+shift+b"]);
		assert.deepEqual(parsed.bindings["jobs.list.toggle"], ["alt+j"], "one action naming a key twice is no conflict");
		assert.deepEqual(parsed.issues, [
			"f: keybindings binds alt+shift+s to both agents.panel.toggle and jobs.panel.toggle; neither uses it",
		]);
	});

	void it("registers the configured keys and none for a turned-off action, and shows no notice for a bad entry", async () => {
		writeKeybindings({
			"jobs.panel.toggle": "alt+shift+b",
			"jobs.list.toggle": [],
			"agents.list.toggle": ["alt+s", "f6"],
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
				ui.notifications.filter((note) => note.message.includes("bogus")),
				[],
				"a bad entry falls back without a notice",
			);
			await host.shutdownSession(extensionContext({ cwd, hasUI: false, ui }));
		} finally {
			process.chdir(before);
		}
	});

	void it("names the first configured key in the overflow rows, and the command when the key is turned off", () => {
		assert.deepEqual(overflowRows(), {
			jobs: "... (+1 more job — Ctrl+Alt+B to show all)",
			agents: "... (+2 more subagents — Alt+S to show all)",
		});
		setKeyTextPlatform("darwin");
		assert.equal(shortcutLabel("jobs.list.toggle"), "Ctrl+Option+B", "Pi's name for alt on macOS");
		setKeyTextPlatform("linux");
		loadKeybindings(writeKeybindings({ "jobs.list.toggle": ["ctrl+shift+b", "alt+j"], "agents.list.toggle": [] }));
		assert.equal(shortcutLabel("jobs.list.toggle"), "Ctrl+Shift+B");
		assert.deepEqual(overflowRows(), {
			jobs: "... (+1 more job — Ctrl+Shift+B to show all)",
			agents: "... (+2 more subagents — /subagents to show all)",
		});
	});
	void it("rejects the combinations pi-tui's matchesKey can never match, and keeps those a real encoded key matches", () => {
		const rejected = [
			"ctrl+escape",
			"shift+esc",
			"alt+escape",
			"super+escape",
			"alt+clear",
			"ctrl+shift+clear",
			"super+clear",
		];

		for (const key of rejected) {
			const parsed = parseKeybindings({ "jobs.list.toggle": key }, "f", []);

			assert.deepEqual(parsed.bindings["jobs.list.toggle"], ["ctrl+alt+b"], key);
			assert.match(
				parsed.issues[0] ?? "",
				/which is not a key Pi can match; jobs\.list\.toggle uses its default ctrl\+alt\+b/,
				key,
			);
		}

		assert.equal(matchesKey("\x1b[27;5u", "ctrl+escape"), false, "Kitty's own ctrl+escape is not matched");
		assert.equal(matchesKey("\x1b[27;3u", "alt+escape"), false);
		assert.equal(matchesKey("\x1b[1;3E", "alt+clear"), false, "xterm's alt+clear form is not matched");

		const accepted = [
			["ctrl+enter", "\x1b[13;5u"],
			["alt+tab", "\x1b[9;3u"],
			["ctrl+backspace", "\x1b[127;5u"],
			["ctrl+space", "\x1b[32;5u"],
			["shift+clear", "\x1b[e"],
			["ctrl+shift+b", "\x1b[98;6u"],
			["super+k", "\x1b[107;9u"],
			["alt+shift+b", "\x1b[98;4u"],
		] as const;

		for (const [key, sequence] of accepted) {
			assert.equal(matchesKey(sequence, key), true, `${key} matches ${JSON.stringify(sequence)}`);
			assert.deepEqual(parseKeybindings({ "jobs.list.toggle": key }, "f", []), {
				bindings: { ...DEFAULTS, "jobs.list.toggle": [key] },
				issues: [],
			});
		}
	});

	void it("drops a configured key that is another spelling of a key Pi keeps, reports it, and falls back to the default when no key is left", () => {
		const dir = writeKeybindings({
			"agents.panel.toggle": "return",
			"jobs.panel.toggle": ["Esc", "f6"],
			"jobs.list.toggle": "ctrl+shift+p",
		});

		writeFileSync(join(dir, "keybindings.json"), JSON.stringify({ "app.model.cycleBackward": "shift+ctrl+p" }));

		for (const [sequence, written, pi] of [
			["\r", "return", "enter"],
			["\x1b", "Esc", "escape"],
			["\x1b[112;6u", "ctrl+shift+p", "shift+ctrl+p"],
		] as const) {
			assert.equal(piMatchesKey(sequence, written) && matchesKey(sequence, pi), true, `${written} is ${pi} to Pi`);
		}

		const where = join(dir, "pi-subagents.json");

		assert.deepEqual(loadKeybindings(dir), {
			bindings: { ...DEFAULTS, "jobs.panel.toggle": ["f6"] },
			issues: [
				`${where}: enter for agents.panel.toggle is a key Pi keeps for tui.input.submit; agents.panel.toggle does not use it`,
				`${where}: ctrl+shift+p for jobs.list.toggle is a key Pi keeps for app.model.cycleBackward; jobs.list.toggle does not use it`,
				`${where}: escape for jobs.panel.toggle is a key Pi keeps for app.interrupt; jobs.panel.toggle does not use it`,
			],
		});
	});

	void it("drops a default the user's Pi keybindings.json gives to an action Pi keeps, also under the action's old name, and keeps the rest in one spelling", () => {
		const dir = writeKeybindings({ "jobs.panel.toggle": "Shift+Alt+B" });

		writeFileSync(
			join(dir, "keybindings.json"),
			JSON.stringify({ selectModel: "alt+s", "app.tools.expand": ["ctrl+o", "ctrl+alt+b"] }),
		);
		const { bindings, issues } = loadKeybindings(dir);

		assert.deepEqual(bindings, {
			...DEFAULTS,
			"agents.list.toggle": [],
			"jobs.list.toggle": [],
			"jobs.panel.toggle": ["alt+shift+b"],
		});
		assert.equal(issues.length, 2, issues.join("\n"));
		assert.equal(shortcutLabel("agents.list.toggle"), undefined);
	});

	void it("gives neither action a key another action holds under a spelling pi-tui matches on the same input", () => {
		const pairs = [
			["ctrl+i", "tab", "\t", false],
			["ctrl+h", "backspace", "\x08", false],
			["alt+b", "alt+left", "\x1bb", false],
			["shift+!", "!", "\x1b[27;2;33~", false],
			["ctrl+j", "shift+enter", "\n", true],
			["ctrl+_", "ctrl+-", "\x1f", false],
		] as const;

		try {
			for (const [first, second, sequence, kitty] of pairs) {
				setKittyProtocolActive(kitty);
				assert.equal(matchesKey(sequence, first) && matchesKey(sequence, second), true, `${first} and ${second}`);

				const parsed = parseKeybindings({ "agents.panel.toggle": [first, "f6"], "jobs.panel.toggle": second }, "f", []);

				assert.deepEqual(parsed.bindings["agents.panel.toggle"], ["f6"], first);
				assert.deepEqual(parsed.bindings["jobs.panel.toggle"], [], second);
				assert.match(parsed.issues.join("\n"), /which Pi matches as one key press; neither uses it/);
			}
		} finally {
			setKittyProtocolActive(false);
		}

		const apart = parseKeybindings({ "agents.panel.toggle": "ctrl+j", "jobs.panel.toggle": "ctrl+m" }, "f", []);

		assert.deepEqual(apart.issues, [], "\\n and \\r are two inputs");
	});
});
