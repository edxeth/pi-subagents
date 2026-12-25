import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Leftovers } from "../../src/jobs/background-job-group.ts";
import type { BackgroundJob } from "../../src/jobs/background-jobs.ts";
import { assert } from "./index.ts";
import { ExtensionRecorder } from "./extension-recorder.ts";
import { RENDER_KEY_HINTS, RENDERER_THEME_BACKGROUND, RENDERER_THEME_FOREGROUND, rendererTheme } from "./theme.ts";
import { stripAnsi } from "./overlay-harness.ts";
import {
	type BackgroundDisplay,
	endedStopDisplay,
	type LeftoverStop,
	exitDisplay,
	statusDisplay,
} from "../../src/jobs/command/background-command-display.ts";
import {
	type BackgroundCallArgs,
	renderBackgroundCall,
	renderBackgroundResult,
} from "../../src/jobs/command/background-command-render.ts";
import { registerBackgroundExitRenderer } from "../../src/jobs/command/background-exit-render.ts";
import type { Paint } from "../../src/observe/subagent-status-paint.ts";

export const theme = rendererTheme();

export const NOW = 1_800_000_000_000;

export const LOG_PATH = join(homedir(), ".pi/history/p/artifacts/s/background-command/j-1a2b.log");

export const ESC = String.fromCharCode(27);

const BEL = String.fromCharCode(7);

export const HOSTILE = `echo ${ESC}]52;c;cHduZWQ=${BEL}${ESC}[2J${ESC}[31mred${ESC}[0m`;

let highlights = 0;

export function resetHighlights() {
	highlights = 0;
}

export function highlightCount() {
	return highlights;
}

const plainHighlight = (code: string) => {
	highlights++;

	return code.split("\n");
};

export function job(fields: Partial<BackgroundJob> = {}) {
	return {
		id: "j-1a2b",
		command: "npm run build",
		cwd: "/project",
		logPath: LOG_PATH,
		startedAt: NOW - 130_000,
		state: "running",
		logCuts: 0,
		pid: 4242,
		outputAt: NOW - 3000,
		...fields,
	} satisfies BackgroundJob;
}

export function ended(fields: Partial<BackgroundJob> = {}) {
	return job({ state: "exited", exitCode: 0, endedAt: NOW - 60_000, ...fields });
}

export function logOf(count: number, filler = "") {
	return Array.from({ length: count }, (_, index) => `line ${index + 1} ${filler}`.trimEnd());
}

export function plain(rows: readonly string[]) {
	return rows.map((row) => stripAnsi(row).trimEnd());
}

interface Details {
	display?: BackgroundDisplay;
	action?: string;
	id?: string;
	pid?: number;
	logPath?: string;
	jobs?: string[];
}

const keyHint: Paint["keyHint"] = (binding, words) => RENDER_KEY_HINTS.keyHint(binding, words);

export function render(
	details: Details | undefined,
	text: string,
	options: { expanded?: boolean; width?: number; isError?: boolean } = {},
) {
	const result = { content: [{ type: "text", text }], details } satisfies AgentToolResult<unknown>;

	return renderBackgroundResult(
		result,
		{ expanded: options.expanded ?? false },
		theme,
		{ ...RENDER_KEY_HINTS, isError: options.isError ?? false },
		plainHighlight,
	).render(options.width ?? 100);
}

export function status(running: BackgroundJob, log: string[], more = false) {
	return {
		details: { display: statusDisplay(running, { lines: log, more }, NOW) },
		text: `Job j-1a2b running: x. Log: /x.log (last lines):\n${log.join("\n")}`,
	};
}

export function call(args: BackgroundCallArgs, width = 100, expanded = false) {
	return renderBackgroundCall(args, theme, { ...RENDER_KEY_HINTS, expanded }, plainHighlight).render(width);
}

export interface ExitDetails {
	id?: string;
	state?: string;
	exitCode?: number | null;
	logPath?: string;
	display?: unknown;
}

export function exitRenderer(rendering = theme) {
	const recorder = new ExtensionRecorder();

	registerBackgroundExitRenderer(recorder.api, plainHighlight);

	return (details: ExitDetails | undefined, content: string, expanded = false, width = 100) => {
		const component = recorder.renderCustomMessage(
			"background_command_exit",
			{ role: "custom", customType: "background_command_exit", content, display: true, details, timestamp: NOW },
			{ expanded, outputPad: 1, ...RENDER_KEY_HINTS },
			rendering,
		);

		assert.ok(component, "the exit renderer always draws");

		return component.render(width);
	};
}

export function exitOf(done: BackgroundJob, log: string[], more = false) {
	return {
		details: {
			id: done.id,
			state: done.state,
			exitCode: done.exitCode,
			logPath: done.logPath,
			display: exitDisplay(done, {
				tail: { lines: log, more },
				pruneError: undefined,
			}),
		},
		content: `Background job ${done.id} ended. Log: /x.log (last lines):\n${log.join("\n")}`,
	};
}

const RED_BG = `${ESC}[48;2;255;0;0m`;

const GREEN_BG = `${ESC}[48;2;0;255;0m`;

export function backgroundOf(rows: readonly string[]) {
	const all = rows.join("");

	if (all.includes(GREEN_BG)) return "success";

	return all.includes(RED_BG) ? "error" : "neutral";
}

export const PAINTED = new Theme(
	RENDERER_THEME_FOREGROUND,
	{ ...RENDERER_THEME_BACKGROUND, toolSuccessBg: "#00ff00", toolErrorBg: "#ff0000" },
	"truecolor",
);

export function paintOf(expanded: boolean, width: number) {
	return { theme, highlight: plainHighlight, expanded, keyHint, width } satisfies Paint;
}

export function squeeze(lines: string[]) {
	return lines.join("").replace(/\s/g, "");
}

export function drawEndedStop(outcome: LeftoverStop, expanded = false) {
	const leftovers: Leftovers =
		outcome === "unconfirmed" ? { kind: "unconfirmed" } : { kind: "processes", members: [{ pid: 4243, startedAt: 1 }] };

	const done = ended({ command: "make", leftovers: outcome === "none" ? undefined : leftovers });

	return plain(render({ display: endedStopDisplay(done, done.leftovers, outcome, NOW) }, "x", { expanded }));
}

export function orderOf(rows: string[]) {
	return [
		rows.findIndex((row) => row.includes("! 2 processes")),
		rows.findIndex((row) => row.includes("log cut 3 times")),
		rows.findIndex((row) => row.trim() === "done"),
	];
}

export function indentOf(row: string) {
	return row.length - row.trimStart().length;
}

export function exitBody(rows: readonly string[]) {
	const at = rows.findIndex((row) => row.includes(" — "));

	assert.ok(at >= 0, "an exit header");

	const body = rows.slice(at + 1, rows.indexOf("", at + 1));

	return body[0]?.trim() === SHORT_HINT.trim() ? body.slice(1) : body;
}

export function hintRows(rows: readonly string[]) {
	return rows.filter((row) => /\.\.\. \(\d+ |… \d+ /.test(row));
}

export const SHORT_HINT = " (ctrl+o to expand)";

interface RowOptions {
	expanded?: boolean;
	width?: number;
	isError?: boolean;
}

export function toolRow(
	args: BackgroundCallArgs,
	details: Details | undefined,
	text: string,
	options: RowOptions = {},
) {
	const expanded = options.expanded ?? false;
	const width = options.width ?? 100;

	const context = {
		...RENDER_KEY_HINTS,
		expanded,
		isError: options.isError ?? false,
		state: {},
		lastComponent: undefined,
	};

	const header = renderBackgroundCall(args, theme, context, plainHighlight);
	const result = { content: [{ type: "text", text }], details } satisfies AgentToolResult<unknown>;
	const body = renderBackgroundResult(result, { expanded }, theme, context, plainHighlight);

	return [...header.render(width), ...body.render(width)];
}

export function expandHints(rows: readonly string[]) {
	return plain(rows).join("\n").split("ctrl+o").length - 1;
}

export function assertShortHint(rows: readonly string[], what: string) {
	const shown = plain(rows).filter((row) => row.trim() !== "");

	assert.equal(expandHints(rows), 1, `one hint in ${what}: ${shown.join("|")}`);
	assert.ok(
		shown[0].endsWith(SHORT_HINT.trimStart()),
		`the title line ends with the short hint in ${what}: ${shown[0]}`,
	);
}

export function assertNoHint(rows: readonly string[], what: string) {
	assert.equal(expandHints(rows), 0, `no hint in ${what}: ${plain(rows).join("|")}`);
}

export function assertCountOnly(rows: readonly string[], what: string) {
	assert.equal(expandHints(rows), 1, `one hint in ${what}: ${plain(rows).join("|")}`);
	assert.equal(hintRows(plain(rows)).length, 1, `the hint is the count in ${what}`);
}

export function readable(rows: readonly string[]) {
	return plain(rows)
		.filter((row) => hintRows([row]).length === 0)
		.map((row) => row.replace(SHORT_HINT, "").replace(SHORT_HINT.trimStart(), "").trim())
		.filter((row) => row !== "");
}

const COMPLETE_SGR = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

export function assertRowsSafe(rows: readonly string[], width: number) {
	for (const row of rows) {
		assert.ok(visibleWidth(row) <= width, `row fits ${width}: ${JSON.stringify(stripAnsi(row))}`);
		assert.equal(row.includes(`${ESC}[0m`), false, "no full reset inside a row");
		assert.equal(
			row.replace(COMPLETE_SGR, "").includes(ESC),
			false,
			`only complete colour escapes: ${JSON.stringify(row)}`,
		);
		assert.equal(row.includes("\t") || row.includes("\n") || row.includes(BEL), false, "no raw tab, newline or BEL");
	}
}
