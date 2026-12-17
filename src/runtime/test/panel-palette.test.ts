import { Theme } from "@earendil-works/pi-coding-agent";
import { backgroundAnsi, foregroundAnsi, mixColors, visibleWidth } from "@earendil-works/pi-tui";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";
import { extensionContext, recordingUi } from "../../../test/support/extension-context.ts";
import { expandedPanels } from "../../../test/support/expanded-panels.ts";
import { RENDERER_THEME_BACKGROUND, RENDERER_THEME_FOREGROUND } from "../../../test/support/theme.ts";
import { stripAnsi } from "../../../test/tools/overlay-harness.ts";
import { cellsOf, type StyledPart, styledCells, truecolorOf } from "../../../test/support/styled-cells.ts";
import type { DeliveryState, RunningSubagent } from "../../types.ts";
import { jobWidgetLines } from "../job-widget.ts";
import { panelPalette } from "../panel-palette.ts";
import { SubagentWidgetManager } from "../widget.ts";

const NOW = Date.parse("2026-12-17T12:00:00Z");

function runningJob(id: string, title: string, startedAt = NOW - 398_000) {
	return {
		id,
		state: "running" as const,
		startedAt,
		command: "npm run verify",
		title,
		cwd: "/w",
		logPath: `/w/${id}.log`,
		logCuts: 0,
	};
}

const concrete = () =>
	new Theme(
		{ ...RENDERER_THEME_FOREGROUND, mdHeading: "#d0b050", borderAccent: "#60a0e0", text: "#e0e0e0" },
		{ ...RENDERER_THEME_BACKGROUND, toolPendingBg: "#283228" },
		"truecolor",
	);

const darkTheme = () =>
	new Theme(
		{
			...RENDERER_THEME_FOREGROUND,
			mdHeading: "#d0b050",
			borderAccent: "#60a0e0",
			accent: "#8abeb7",
			muted: "#808080",
			text: "#e0e0e0",
		},
		{ ...RENDERER_THEME_BACKGROUND, toolPendingBg: "#283228" },
		"truecolor",
		{ appearance: "dark" },
	);

const lightTheme = () =>
	new Theme(
		{
			...RENDERER_THEME_FOREGROUND,
			mdHeading: "#7a5c00",
			borderAccent: "#1f5fa0",
			accent: "#2a7a70",
			muted: "#6a6a6a",
			text: "#202020",
		},
		{ ...RENDERER_THEME_BACKGROUND, toolPendingBg: "#e8ecef" },
		"truecolor",
		{ appearance: "light" },
	);

const systemThemeWithoutReportedColors = () =>
	new Theme(
		{ ...RENDERER_THEME_FOREGROUND, mdHeading: 3, borderAccent: 4, accent: 6, muted: 8, text: "" },
		{ ...RENDERER_THEME_BACKGROUND, toolPendingBg: "" },
		"256color",
	);

const tintedText = (line: string) =>
	styledCells(line)
		.filter((cell) => cell.bg !== undefined)
		.map((cell) => cell.char)
		.join("");

const boldText = (line: string) =>
	styledCells(line)
		.filter((cell) => cell.bold)
		.map((cell) => cell.char)
		.join("");

const PLAIN_AFTER = { char: "x", fg: undefined, bg: undefined, bold: false };

// WARNING: expected colors come from DESIGN.md's recipes through Pi's own mixer, never from panel-palette.ts, the code under test.
function designColors(theme: Theme, accentToken: "mdHeading" | "borderAccent") {
	const { colors } = theme;
	const accent = mixColors(colors[accentToken], colors.text, theme.appearance === "light" ? 0.56 : 0.24);

	return {
		accent: truecolorOf(foregroundAnsi(accent, "truecolor")),
		tint: truecolorOf(backgroundAnsi(mixColors(colors.toolPendingBg, accent, 0.07), "truecolor")),
		secondary: truecolorOf(foregroundAnsi(mixColors(colors.muted, colors.text, 0.48), "truecolor")),
		agentType: truecolorOf(foregroundAnsi(mixColors(colors.accent, colors.text, 0.23), "truecolor")),
		text: truecolorOf(theme.getFgAnsi("text")),
	};
}

function runningAgent(name: string, type: string, deliveryState: DeliveryState, dir: string) {
	return {
		id: name,
		name,
		agent: type,
		task: "Unused",
		title: `Work for ${name}`,
		mode: "background",
		executionState: "running",
		deliveryState,
		parentClosePolicy: "continue",
		blocking: false,
		async: true,
		startTime: NOW - 400_000,
		// WARNING: the session file is never written; one that exists makes the widget replace the step and stats set here.
		sessionFile: join(dir, `${name}.jsonl`),
		modelRef: "openai/gpt-x",
		toolUses: 3,
		activity: "thinking…",
		activityStartedAt: NOW - 40_000,
	} satisfies RunningSubagent;
}

function agentsPanelLines(theme: Theme, agents: RunningSubagent[]) {
	const ui = recordingUi({ theme });
	const widget = new SubagentWidgetManager(() => agents, expandedPanels());

	widget.attachContext(extensionContext({ ui, mode: "rpc" }));

	try {
		const content = ui.widgets.findLast((entry) => entry.key === "subagent-status")?.content;

		assert.ok(Array.isArray(content), "the panel was sent as text lines");

		return content;
	} finally {
		widget.reset();
	}
}

void describe("panel palette (DESIGN.md: tinted headings over plain rows)", () => {
	void it("tints a heading from its glyph through its mark, spaces included, and no row", () => {
		const lines = jobWidgetLines(concrete(), [runningJob("j-2277", "Full pre-push check")], NOW, 80);

		assert.equal(stripAnsi(lines[0] ?? ""), "■ Jobs · 1 running · 6m 38s [-]");
		assert.equal(tintedText(lines[0] ?? ""), "■ Jobs · 1 running · 6m 38s [-]");
		assert.equal(tintedText(lines[1] ?? ""), "", "the rows keep the terminal background");
	});

	void it("keeps the tint and bold closed and the mark whole when a narrow width cuts the heading", () => {
		for (const width of [8, 12, 20, 31]) {
			const [heading = ""] = jobWidgetLines(concrete(), [runningJob("j-2277", "Full pre-push check")], NOW, width);

			assert.ok(visibleWidth(heading) <= width, `${JSON.stringify(stripAnsi(heading))} fits ${width}`);
			assert.ok(stripAnsi(heading).endsWith(" [-]"), `the mark is whole at ${width}`);
			assert.deepEqual(styledCells(`${heading}x`).at(-1), PLAIN_AFTER, `nothing stays open at ${width}`);
			assert.equal(tintedText(heading), stripAnsi(heading), `the whole cut heading is tinted at ${width}`);
		}
	});

	void it("keeps a cut row's colors from running past its end", () => {
		const [, row = ""] = jobWidgetLines(concrete(), [runningJob("j-2277", "Full pre-push check")], NOW, 9);

		assert.ok(stripAnsi(row).endsWith("…"), JSON.stringify(stripAnsi(row)));
		assert.deepEqual(styledCells(`${row}x`).at(-1), PLAIN_AFTER);
	});

	void it("draws an indexed theme with its own tokens on the terminal background", () => {
		const theme = systemThemeWithoutReportedColors();
		const lines = jobWidgetLines(theme, [runningJob("j-2277", "Full pre-push check")], NOW, 80);
		const agents = panelPalette(theme, "agents").heading("●", "Agents", ["1 running", "6m 39s"], true, 80);

		assert.equal(tintedText(lines[0] ?? ""), "", "no background is guessed");
		assert.ok(lines[0]?.startsWith(theme.getFgAnsi("mdHeading")), JSON.stringify(lines[0]));
		assert.ok(agents.startsWith(theme.getFgAnsi("borderAccent")), JSON.stringify(agents));
		assert.equal(stripAnsi(agents), "● Agents · 1 running · 6m 39s [+]");
	});

	void it("keeps bold on the glyph, the label, the mark and an awaited agent's type when a theme has only palette indices", () => {
		const palette = panelPalette(systemThemeWithoutReportedColors(), "agents");

		assert.equal(boldText(palette.heading("●", "Agents", ["1 running", "6m 39s"], false, 80)), "●Agents[-]");
		assert.equal(boldText(palette.agentType("(worker)", true)), "(worker)", "the type of an agent the parent waits on");
		assert.equal(boldText(palette.agentType("(worker)", false)), "", "a background agent's type");
	});

	void it("draws each part of the Jobs heading and rows in the color and weight DESIGN.md gives it, on a dark and a light theme", () => {
		const untitled = { ...runningJob("j-2278", "unused", NOW - 12_000), title: undefined, command: "npm test" };

		for (const theme of [darkTheme(), lightTheme()]) {
			const c = designColors(theme, "mdHeading");

			const [heading = "", titled = "", command = ""] = jobWidgetLines(
				theme,
				[runningJob("j-2277", "Full pre-push check"), untitled],
				NOW,
				80,
			);

			const headingParts: StyledPart[] = [
				["■", c.accent, true],
				[" ", c.text],
				["Jobs", c.accent, true],
				[" · ", c.secondary],
				["2 running", c.text],
				[" · ", c.secondary],
				["6m 38s", c.text],
				[" ", c.text],
				["[-]", c.accent, true],
			];

			assert.deepEqual(styledCells(heading), cellsOf(headingParts, c.tint), `heading on ${theme.appearance}`);
			assert.deepEqual(
				styledCells(titled),
				cellsOf([
					["├─", c.secondary],
					[" ", undefined],
					["▸", c.accent, true],
					[" ", undefined],
					["Full pre-push check", c.text, true],
					[" · j-2277 · ", c.secondary],
					["6m 38s", c.text],
				]),
				`a titled job on ${theme.appearance}`,
			);
			assert.deepEqual(
				styledCells(command),
				cellsOf([
					["└─", c.secondary],
					[" ", undefined],
					["▸", c.accent, true],
					[" ", undefined],
					["npm test", c.text],
					[" · j-2278 · ", c.secondary],
					["12s", c.text],
				]),
				`a job shown by its command on ${theme.appearance}`,
			);
		}
	});

	void it("draws each part of the Agents heading and rows in the color and weight DESIGN.md gives it, the type bold only while the parent waits", (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: NOW });
		const dir = createTestDir();

		for (const theme of [darkTheme(), lightTheme()]) {
			const c = designColors(theme, "borderAccent");

			const lines = agentsPanelLines(theme, [
				runningAgent("api-builder", "worker", "awaited", dir),
				runningAgent("diff-reviewer", "reviewer", "detached", dir),
			]);

			const headingParts: StyledPart[] = [
				["●", c.accent, true],
				[" ", c.text],
				["Agents", c.accent, true],
				[" · ", c.secondary],
				["2 running", c.text],
				[" · ", c.secondary],
				["6m 40s", c.text],
				[" ", c.text],
				["[-]", c.accent, true],
			];

			const agentRows = (connector: string, childConnector: string, name: string, type: StyledPart) =>
				[
					[
						[connector, c.secondary],
						[" ", undefined],
						["▸", c.accent, true],
						[" ", undefined],
						[name, c.text, true],
						[" ", undefined],
						type,
						[" ", undefined],
						["· 3 tool uses", c.secondary],
					],
					[
						[childConnector, c.secondary],
						[`  Work for ${name}`, c.text],
						[" · openai/gpt-x", c.secondary],
					],
					[
						[childConnector, c.secondary],
						["  ", undefined],
						["thinking…", c.accent, true],
						[" · ", c.secondary],
						["40s", c.text],
					],
				] satisfies StyledPart[][];

			const expected = [
				cellsOf(headingParts, c.tint),
				...agentRows("├─", "│  ", "api-builder", ["(worker)", c.accent, true]).map((parts) => cellsOf(parts)),
				...agentRows("└─", "   ", "diff-reviewer", ["(reviewer)", c.agentType]).map((parts) => cellsOf(parts)),
			];

			assert.deepEqual(lines.map(styledCells), expected, `Agents panel on ${theme.appearance}`);
		}
	});
});
