import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { stripAnsi } from "../../../test/support/overlay-harness.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { RENDER_KEY_HINTS, rendererTheme } from "../../../test/support/theme.ts";
import type { DisplayStep, StatusDetails, StatusDisplay } from "../subagent-status-display.ts";
import { PREVIEW_LINES } from "../subagent-status-paint.ts";
import { renderStatusCall, renderStatusResult } from "../subagent-status-render.ts";

const theme = rendererTheme();

const OSC52 = "\u001b]52;c;YQ==\u0007";

const CSI = "\u001b[2J";

const C1 = "\u009b31m";

function hostile(label: string) {
	return `${label}${OSC52}${CSI}${C1}end`;
}

function result(display: StatusDisplay | undefined, text = "Observation data from x\nagent text") {
	return {
		content: [{ type: "text", text }],
		details: display === undefined ? undefined : { view: "x", display },
	} satisfies AgentToolResult<StatusDetails | undefined>;
}

function component(display: StatusDisplay | undefined, expanded = false, text?: string) {
	const calls: string[] = [];

	const highlight = (code: string) => {
		calls.push(code);

		return code.split("\n");
	};

	const view = renderStatusResult(
		result(display, text),
		{ expanded },
		theme,
		{ ...RENDER_KEY_HINTS, args: { who: "worker" } },
		highlight,
	);

	return { view, calls };
}

function assertNoTerminalControl(lines: readonly string[]) {
	for (const line of lines) {
		// oxlint-disable-next-line no-control-regex -- the renderer's own styles are the one escape sequence allowed
		const withoutStyles = line.replace(/\u001b\[[0-9;]*m/g, "");

		// oxlint-disable-next-line no-control-regex -- the test looks for control characters
		assert.doesNotMatch(withoutStyles, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/, JSON.stringify(line));
	}
}

const step = {
	number: "1",
	depth: 0,
	call: { tool: hostile("bash"), code: hostile("echo "), language: "bash" },
	state: "ok",
	note: hostile("note"),
	match: hostile("match"),
} satisfies DisplayStep;

const displays: StatusDisplay[] = [
	{
		kind: "open",
		name: hostile("worker"),
		step: { ...step, state: "ok" },
		code: { tool: "bash", code: hostile("echo "), language: "bash" },
		args: [hostile("cwd: ")],
		output: { lines: [hostile("before"), hostile("after")], more: hostile("more") },
		notes: [hostile("note")],
		more: hostile("More: "),
	},
	{
		kind: "summary",
		name: hostile("worker"),
		state: "running",
		headline: hostile("headline"),
		call: { tool: "read", path: hostile("/tmp/x") },
		output: { lines: [hostile("so far")] },
		facts: hostile("facts"),
		reply: hostile("reply"),
		failure: hostile("failure"),
		jobs: [
			{
				id: "j-1",
				state: "running",
				call: { tool: "bash", code: hostile("npm ") },
				note: hostile("job"),
				output: [hostile("log")],
			},
		],
	},
	{ kind: "steps", name: "worker", search: true, steps: [{ ...step, state: "ok" }], notes: [hostile("note")] },
	{
		kind: "roster",
		label: "running children",
		rows: [{ name: hostile("w"), agent: hostile("a"), path: hostile("p"), state: "ok", text: hostile("t") }],
		more: 0,
	},
	{ kind: "note", tone: "error", text: `${hostile("refused")}\n${hostile("second")}` },
];

void describe("user view of subagent_status is safe and bounded (review F1, F6, F7)", () => {
	void it("sends no control character or terminal sequence from child or argument text to the terminal (F1)", () => {
		for (const display of [...displays, undefined]) {
			for (const expanded of [false, true]) {
				const { view } = component(display, expanded, `Observation data\n${hostile("fallback")}`);
				assertNoTerminalControl(view.render(100));
			}
		}

		const header = renderStatusCall({ who: hostile("worker"), search: hostile("x") }, theme).render(100);
		assertNoTerminalControl(header);
	});

	void it("shows at most the preview rows at the current width while collapsed, with the expand hint (F6)", () => {
		const display: StatusDisplay = {
			kind: "open",
			name: "worker",
			step: { number: "1", depth: 0, call: { tool: "bash", code: "x", language: "bash" }, state: "ok", note: "" },
			output: { lines: ["a".repeat(2000)] },
		};

		for (const width of [60, 80, 160]) {
			const lines = stripAnsi(component(display).view.render(width).join("\n")).split("\n");
			const body = lines.slice(2);

			assert.ok(body.length <= PREVIEW_LINES + 1, `width ${width}: ${body.length} rows`);
			assert.match(body.at(-1) ?? "", /to expand/);
			assert.ok(lines.every((line) => visibleWidth(line) <= width));
		}

		const expanded = component(display, true).view.render(80);
		assert.ok(expanded.length > PREVIEW_LINES + 3);
	});

	void it("highlights only the shown preview, and once per width across Pi's redraws (F7)", () => {
		const display: StatusDisplay = {
			kind: "open",
			name: "worker",
			step: { number: "1", depth: 0, call: { tool: "read", path: "x.py" }, state: "ok", note: "" },
			output: { lines: Array.from({ length: 25 }, (_, line) => `line ${line}`), path: "x.py" },
		};

		const shared = result(display);
		const calls: string[] = [];

		const view = renderStatusResult(shared, { expanded: false }, theme, { ...RENDER_KEY_HINTS }, (code) => {
			calls.push(code);

			return code.split("\n");
		});

		view.render(120);
		view.render(120);

		assert.deepEqual(
			calls.map((code) => code.split("\n").length),
			[PREVIEW_LINES],
		);

		const again = renderStatusResult(
			shared,
			{ expanded: false },
			theme,
			{ ...RENDER_KEY_HINTS, lastComponent: view },
			() => {
				throw new Error("highlighted again on a redraw");
			},
		);

		assert.equal(again.render(120).length, view.render(120).length);
	});

	void it("highlights only the visible part of a long, partly visible line: the start of code, the tail of output (F7)", () => {
		const summary = component({
			kind: "summary",
			name: "worker",
			state: "running",
			headline: "bash running",
			call: { tool: "bash", code: `HEAD${"X".repeat(16_000)}`, language: "bash" },
			facts: "",
		});

		const preview = summary.view.render(80).map(stripAnsi);
		const highlighted = summary.calls.join("");

		assert.ok(highlighted.length <= 2 * PREVIEW_LINES * 80, `highlighted ${highlighted.length} chars`);
		assert.ok(highlighted.startsWith("HEAD"));
		assert.ok(preview.some((line) => line.includes("HEAD")));
		assert.ok(preview.some((line) => line.includes("to expand")));

		const output = component({
			kind: "open",
			name: "worker",
			step: { ...step, call: { tool: "read", path: "/tmp/a.py" } },
			output: { lines: [`${"Y".repeat(16_000)}TAIL`], path: "/tmp/a.py", tail: true },
		});

		output.view.render(80);
		const tail = output.calls.join("");

		assert.ok(tail.length <= 2 * PREVIEW_LINES * 80, `highlighted ${tail.length} chars`);
		assert.ok(tail.endsWith("TAIL"));
	});
});
