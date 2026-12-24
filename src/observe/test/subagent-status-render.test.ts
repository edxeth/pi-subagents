import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { stripAnsi } from "../../../test/support/overlay-harness.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../test/support/theme.ts";
import type { StatusDetails, StatusDisplay } from "../subagent-status-display.ts";
import { PREVIEW_LINES } from "../subagent-status-paint.ts";
import { renderStatusCall, renderStatusResult } from "../subagent-status-render.ts";
import type { StatusParams } from "../subagent-status-request.ts";

const theme = rendererTheme();

function recordingHighlight() {
	const calls: Array<{ code: string; language: string }> = [];

	const highlight = (code: string, language: string) => {
		calls.push({ code, language });

		return code.split("\n").map((line) => `<${language}>${line}`);
	};

	return { calls, highlight };
}

function render(
	display: StatusDisplay | undefined,
	expanded = false,
	args: StatusParams = { who: "osd-worker" },
	width = 120,
	plain = false,
) {
	const recording = recordingHighlight();
	const { calls } = recording;
	const highlight = plain ? (code: string) => code.split("\n") : recording.highlight;

	const result: AgentToolResult<StatusDetails | undefined> = {
		content: [{ type: "text", text: "Observation data from the pi-subagents runtime at 12:00:00 UTC.\nagent text" }],
		details: display === undefined ? undefined : { view: "x", display },
	};

	const component = renderStatusResult(result, { expanded }, theme, { ...RENDER_KEY_HINTS, args }, highlight);

	return {
		lines: stripAnsi(component.render(width).join("\n"))
			.split("\n")
			.map((line) => line.trimEnd()),
		calls,
	};
}

function header(args: StatusParams) {
	return stripAnsi(renderStatusCall(args, theme).render(120).join("\n")).trimEnd();
}

const longFile = Array.from({ length: 25 }, (_, line) => `line ${line + 1}`);

void describe("subagent_status user view", () => {
	void it("names the child once in the header, with the view as a hint", () => {
		assert.equal(header({}), "▸ Status · running children");
		assert.equal(header({ who: "osd-worker" }), "▸ Status osd-worker");
		assert.equal(header({ who: "osd-worker", steps: "-5" }), "▸ Status osd-worker · steps -5");
		assert.equal(header({ who: "osd-worker", search: "(?i)fail|error" }), "▸ Status osd-worker · search /fail|error/i");
		assert.equal(header({ who: "osd-worker", open: "6" }), "▸ Status osd-worker · open #6");
	});

	void it("shows a running summary with its call highlighted as bash and labelled times", () => {
		const display: StatusDisplay = {
			kind: "summary",
			name: "osd-worker",
			state: "running",
			headline: "bash running 12m 0s · last output 11m 0s ago",
			call: { tool: "bash", code: "hyprctl dispatch dpms off", language: "bash" },
			output: { lines: ["waiting", "pill shown"] },
			facts: "14m 0s total · 6 turns · 5 tool calls · ctx 47k/1M (5%)",
			reply: "Testing the wake hook now.",
		};

		const collapsed = render(display);

		assert.deepEqual(collapsed.calls, [{ code: "hyprctl dispatch dpms off", language: "bash" }]);
		assert.equal(collapsed.lines[0], "  ⏵ bash running 12m 0s · last output 11m 0s ago");
		assert.ok(collapsed.lines.includes("  <bash>hyprctl dispatch dpms off"));
		assert.ok(collapsed.lines.some((line) => /2 lines of output so far, ctrl\+o to expand/.test(line)));
		assert.ok(!collapsed.lines.some((line) => line.includes("pill shown")));
		assert.ok(collapsed.lines.includes("  14m 0s total · 6 turns · 5 tool calls · ctx 47k/1M (5%)"));
		assert.ok(!collapsed.lines.some((line) => line.includes("osd-worker")), "the header names the child");
		assert.ok(render(display, true).lines.includes("  pill shown"));
	});

	void it("lists steps one per row with their state icons and highlighted commands", () => {
		const display: StatusDisplay = {
			kind: "steps",
			name: "osd-worker",
			steps: [
				{ number: "4", depth: 0, call: { tool: "read", path: "src/osd/volume.py" }, state: "ok", note: "3.1 KB" },
				{
					number: "6",
					depth: 0,
					call: { tool: "bash", code: "pytest -q", language: "bash" },
					state: "error",
					note: "error · 117 B",
				},
				{
					number: "8",
					depth: 0,
					call: { tool: "bash", code: "sleep 2", language: "bash" },
					state: "running",
					note: "",
				},
			],
			notes: [],
		};

		const { lines, calls } = render(display);

		assert.match(lines[0], /^ {2}#4 read {2}src\/osd\/volume\.py +✓ 3\.1 KB$/);
		assert.match(lines[1], /^ {2}#6 bash {2}<bash>pytest -q +✗ error · 117 B$/);
		assert.match(lines[2], /^ {2}#8 bash {2}<bash>sleep 2 +⏵$/);
		assert.deepEqual(
			calls.map((call) => call.language),
			["bash", "bash"],
		);
	});

	void it("shows a search with its match count and each matched line", () => {
		const { lines } = render({
			kind: "steps",
			name: "osd-worker",
			search: true,
			steps: [
				{
					number: "6",
					depth: 0,
					call: { tool: "bash", code: "pytest -q", language: "bash" },
					state: "error",
					note: "",
					match: "AssertionError: pill still visible",
				},
			],
			notes: [],
		});

		assert.equal(lines[0], "  1 match");
		assert.match(lines[2], /^ +AssertionError: pill still visible$/);
	});

	void it("opens a read step with its output highlighted by the file's language, 10 lines before Ctrl+O", () => {
		const display: StatusDisplay = {
			kind: "open",
			name: "osd-worker",
			step: { number: "4", depth: 0, call: { tool: "read", path: "src/osd/volume.py" }, state: "ok", note: "3.1 KB" },
			output: { lines: longFile, path: "src/osd/volume.py" },
		};

		const collapsed = render(display);

		assert.match(collapsed.lines[0], /^ {2}read {2}src\/osd\/volume\.py {2}✓ 3\.1 KB · 25 lines$/);
		assert.deepEqual(
			collapsed.calls.map((call) => call.language),
			["python"],
		);
		assert.equal(collapsed.lines.filter((line) => line.includes("<python>line")).length, PREVIEW_LINES);
		assert.equal(collapsed.lines.at(-1), "  ... (15 more lines, ctrl+o to expand)");

		const expanded = render(display, true);
		assert.equal(expanded.lines.filter((line) => line.includes("<python>line")).length, 25);
		assert.ok(!expanded.lines.some((line) => line.includes("to expand")));
	});

	void it("opens a codemode step with its script as JavaScript and the calls inside it", () => {
		const script = "const a = 1;\nawait tools.bash({ command: 'ls' });";

		const { lines, calls } = render({
			kind: "open",
			name: "osd-worker",
			step: {
				number: "3",
				depth: 0,
				call: { tool: "codemode", code: script, language: "javascript" },
				state: "ok",
				note: "72 B",
			},
			code: { tool: "codemode", code: script, language: "javascript" },
			calls: [{ number: "3.1", depth: 1, call: { tool: "bash", code: "ls", language: "bash" }, state: "ok", note: "" }],
			output: { lines: ["{ ok: true }"] },
		});

		assert.deepEqual(calls[0], { code: script, language: "javascript" });
		assert.ok(lines.includes("  <javascript>const a = 1;"));
		assert.ok(lines.some((line) => /#3\.1 bash {2}<bash>ls +✓/.test(line)));
		assert.ok(lines.includes("  { ok: true }"));
	});

	void it("keeps the size on an opened step's header line at 100 and 160 columns", () => {
		const command = "cd ~/projects/shoji-bar && python -m pytest tests/test_osd.py -q";

		const output = [
			"F.",
			"FAILURES",
			"test_hide_after_wake",
			"def test():",
			">  assert",
			"E  AssertionError",
			"1 failed",
		];

		const display: StatusDisplay = {
			kind: "open",
			name: "osd-worker",
			step: {
				number: "7",
				depth: 0,
				call: { tool: "bash", code: command, language: "bash" },
				state: "error",
				note: "error · 311 B",
			},
			code: { tool: "bash", code: command, language: "bash" },
			output: { lines: output },
		};

		for (const width of [98, 158]) {
			const { lines } = render(display, false, { who: "osd-worker" }, width, true);

			assert.match(lines[0], /^ {2}bash {2}cd ~\/projects.* {2}✗ error · 311 B · 7 lines$/, `${width}: ${lines[0]}`);
			assert.ok(
				lines.slice(1).every((line) => !line.includes("7 lines")),
				`${width}: the size stays on line 1`,
			);
			assert.ok(
				lines.some((line) => line.includes(command)),
				`${width}: the whole command is shown`,
			);
		}

		const wide = render(display, false, { who: "osd-worker" }, 158, true).lines;
		assert.ok(wide[0].includes(command), "160 columns fit it whole");
		assert.equal(wide.filter((line) => line.includes(command)).length, 1, "a command that fits is not repeated below");
	});

	void it("shows a refusal as one error line", () => {
		const display: StatusDisplay = {
			kind: "note",
			tone: "error",
			text: "steps and open exclude each other.\nValid forms:\n- {}",
		};

		assert.deepEqual(render(display).lines, [
			"  ✗ steps and open exclude each other.",
			"  ... (2 more lines, ctrl+o to expand)",
		]);
		assert.ok(render(display, true).lines.includes("  Valid forms:"));
	});

	void it("shows a result without a user view as its text without the data header", () => {
		assert.deepEqual(render(undefined).lines, ["  agent text"]);
	});
});
