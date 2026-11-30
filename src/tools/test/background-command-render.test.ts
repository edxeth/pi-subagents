import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import * as fc from "fast-check";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BackgroundJob, Leftovers } from "../../runtime/background-jobs.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import {
	RENDER_KEY_HINTS,
	RENDERER_THEME_BACKGROUND,
	RENDERER_THEME_FOREGROUND,
	rendererTheme,
} from "../../../test/support/theme.ts";
import { stripAnsi } from "../../../test/tools/overlay-harness.ts";
import {
	type BackgroundDisplay,
	endedStopDisplay,
	type LeftoverStop,
	exitDisplay,
	listDisplay,
	startDisplay,
	statusDisplay,
	stoppingDisplay,
} from "../background-command-display.ts";
import { type BackgroundCallArgs, renderBackgroundCall, renderBackgroundResult } from "../background-command-render.ts";
import { registerBackgroundExitRenderer } from "../background-exit-render.ts";
import { blockRows } from "../background-preview.ts";
import { type Paint, PREVIEW_LINES } from "../subagent-status-paint.ts";
import { terminalLogLine } from "../terminal-log-text.ts";

const theme = rendererTheme();

const NOW = 1_800_000_000_000;

const LOG_PATH = join(homedir(), ".pi/history/p/artifacts/s/background-command/j-1a2b.log");

const ESC = String.fromCharCode(27);

const BEL = String.fromCharCode(7);

const HOSTILE = `echo ${ESC}]52;c;cHduZWQ=${BEL}${ESC}[2J${ESC}[31mred${ESC}[0m`;

let highlights = 0;

const plainHighlight = (code: string) => {
	highlights++;

	return code.split("\n");
};

function job(fields: Partial<BackgroundJob> = {}) {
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

function ended(fields: Partial<BackgroundJob> = {}) {
	return job({ state: "exited", exitCode: 0, endedAt: NOW - 60_000, ...fields });
}

function logOf(count: number, filler = "") {
	return Array.from({ length: count }, (_, index) => `line ${index + 1} ${filler}`.trimEnd());
}

function plain(rows: readonly string[]) {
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

function render(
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

function status(running: BackgroundJob, log: string[], more = false) {
	return {
		details: { display: statusDisplay(running, { lines: log, more }, NOW) },
		text: `Job j-1a2b running: x. Log: /x.log (last lines):\n${log.join("\n")}`,
	};
}

function call(args: BackgroundCallArgs, width = 100, expanded = false) {
	return renderBackgroundCall(args, theme, { ...RENDER_KEY_HINTS, expanded }, plainHighlight).render(width);
}

interface ExitDetails {
	id?: string;
	state?: string;
	exitCode?: number | null;
	logPath?: string;
	display?: unknown;
}

function exitRenderer(rendering = theme) {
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

function exitOf(done: BackgroundJob, log: string[], more = false) {
	return {
		details: {
			id: done.id,
			state: done.state,
			exitCode: done.exitCode,
			logPath: done.logPath,
			display: exitDisplay(done, {
				timeoutSeconds: undefined,
				tail: { lines: log, more },
				pruneError: undefined,
			}),
		},
		content: `Background job ${done.id} ended. Log: /x.log (last lines):\n${log.join("\n")}`,
	};
}

const RED_BG = `${ESC}[48;2;255;0;0m`;

const GREEN_BG = `${ESC}[48;2;0;255;0m`;

function backgroundOf(rows: readonly string[]) {
	const all = rows.join("");

	if (all.includes(GREEN_BG)) return "success";

	return all.includes(RED_BG) ? "error" : "neutral";
}

const PAINTED = new Theme(
	RENDERER_THEME_FOREGROUND,
	{ ...RENDERER_THEME_BACKGROUND, toolSuccessBg: "#00ff00", toolErrorBg: "#ff0000" },
	"truecolor",
);

function paintOf(expanded: boolean, width: number) {
	return { theme, highlight: plainHighlight, expanded, keyHint, width } satisfies Paint;
}

function squeeze(lines: string[]) {
	return lines.join("").replace(/\s/g, "");
}

function drawEndedStop(outcome: LeftoverStop, expanded = false) {
	const leftovers: Leftovers =
		outcome === "unconfirmed" ? { kind: "unconfirmed" } : { kind: "processes", members: [{ pid: 4243, startedAt: 1 }] };

	const done = ended({ command: "make", leftovers: outcome === "none" ? undefined : leftovers });

	return plain(render({ display: endedStopDisplay(done, done.leftovers, outcome, NOW) }, "x", { expanded }));
}

function orderOf(rows: string[]) {
	return [
		rows.findIndex((row) => row.includes("! 2 processes")),
		rows.findIndex((row) => row.includes("log cut 3 times")),
		rows.findIndex((row) => row.trim() === "done"),
	];
}

function indentOf(row: string) {
	return row.length - row.trimStart().length;
}

function exitBody(rows: readonly string[]) {
	const at = rows.findIndex((row) => row.includes(" — "));

	assert.ok(at >= 0, "an exit header");

	const body = rows.slice(at + 1, rows.indexOf("", at + 1));

	return body[0]?.trim() === SHORT_HINT.trim() ? body.slice(1) : body;
}

function hintRows(rows: readonly string[]) {
	return rows.filter((row) => /\.\.\. \(\d+ |… \d+ /.test(row));
}

const SHORT_HINT = " (ctrl+o to expand)";

interface RowOptions {
	expanded?: boolean;
	width?: number;
	isError?: boolean;
}

function toolRow(args: BackgroundCallArgs, details: Details | undefined, text: string, options: RowOptions = {}) {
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

function expandHints(rows: readonly string[]) {
	return plain(rows).join("\n").split("ctrl+o").length - 1;
}

function assertShortHint(rows: readonly string[], what: string) {
	const shown = plain(rows).filter((row) => row.trim() !== "");

	assert.equal(expandHints(rows), 1, `one hint in ${what}: ${shown.join("|")}`);
	assert.ok(
		shown[0].endsWith(SHORT_HINT.trimStart()),
		`the title line ends with the short hint in ${what}: ${shown[0]}`,
	);
}

function assertNoHint(rows: readonly string[], what: string) {
	assert.equal(expandHints(rows), 0, `no hint in ${what}: ${plain(rows).join("|")}`);
}

function assertCountOnly(rows: readonly string[], what: string) {
	assert.equal(expandHints(rows), 1, `one hint in ${what}: ${plain(rows).join("|")}`);
	assert.equal(hintRows(plain(rows)).length, 1, `the hint is the count in ${what}`);
}

function readable(rows: readonly string[]) {
	return plain(rows)
		.filter((row) => hintRows([row]).length === 0)
		.map((row) => row.replace(SHORT_HINT, "").replace(SHORT_HINT.trimStart(), "").trim())
		.filter((row) => row !== "");
}

const COMPLETE_SGR = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

function assertRowsSafe(rows: readonly string[], width: number) {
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

void describe("background_command operator view", () => {
	void it("keeps the end of a job's log within 10 rows plus one hint in the log's column", () => {
		const log = logOf(30, "x".repeat(50));
		const { details, text } = status(job(), log);

		for (const width of [20, 40, 72, 110]) {
			const rows = plain(render(details, text, { width }));
			const at = rows.findIndex((row) => hintRows([row]).length > 0);

			assert.ok(at > 0, `a hint at ${width}`);
			assert.equal(rows.slice(at + 1).length, PREVIEW_LINES, `bounded at ${width}`);
			assert.equal(indentOf(rows[at]), indentOf(rows[at + 1]), `the hint stands in the log's column at ${width}`);
			assert.match(rows.at(-1) ?? "", /x$/);
		}
	});

	void it("expanded shows every tail line, the whole command when the row cut it, a blank row before the log, and one log path row", () => {
		const long = `echo ${"argument_".repeat(12)}THE_END`;
		const { details, text } = status(job({ command: long }), logOf(30), true);
		const rows = plain(render(details, text, { expanded: true, width: 60 }));

		for (const line of logOf(30)) assert.ok(rows.includes(`    ${line}`), line);
		assert.ok(rows.join("").replace(/\s/g, "").includes("THE_END"), "the whole command is there");
		assert.equal(rows[rows.indexOf("    line 1") - 1], "", "a blank row between the command block and the log");
		assert.ok(rows[rows.indexOf("    line 1") - 2].includes("THE_END"), "the command block ends right above it");
		const wide = plain(render(details, text, { expanded: true, width: 110 }));

		assert.deepEqual(
			wide.filter((row) => row.includes("Log: ")),
			["  Log: ~/.pi/history/p/artifacts/s/background-command/j-1a2b.log · has earlier lines"],
		);
		assert.equal(
			wide.some((row) => row.includes("earlier lines in the log")),
			false,
		);
		const whole = status(job(), logOf(3), false);

		assert.ok(
			plain(render(whole.details, whole.text, { expanded: true, width: 110 })).includes(
				"  Log: ~/.pi/history/p/artifacts/s/background-command/j-1a2b.log",
			),
			"no earlier-lines remark when the view holds the whole log",
		);
	});

	void it("says the log has no complete line in its last 64 KiB instead of no output, wrapped, never cut", () => {
		const { details, text } = status(ended(), [], true);

		assert.ok(plain(render(details, text)).some((row) => row.trim() === "no complete line in its last 64 KiB"));
		const narrow = plain(render(details, text, { width: 20 }));

		assert.equal(narrow.slice(1).join(" ").includes("…"), false, narrow.join("|"));
		assert.equal(narrow.join(" ").replace(/\s+/g, " ").includes("no complete line in its last 64 KiB"), true);
	});

	void it("bounds a long leftover warning to one row collapsed and joins the pids to it expanded", () => {
		const members = Array.from({ length: 200 }, (_, index) => ({ pid: 1100 + index, startedAt: 1 }));
		const { details, text } = status(ended({ exitCode: 1, leftovers: { kind: "processes", members } }), []);
		const collapsed = plain(render(details, text, { width: 40 }));

		assert.equal(collapsed.length, 3, collapsed.join("|"));
		assert.match(collapsed[1], /^ {4}! 200 processes still running in .*…$/);
		assert.ok(
			plain(render(details, text, { expanded: true, width: 200 }))
				.join(" ")
				.includes("! 200 processes still running in its group · pids 1100, 1101"),
		);
	});

	void it("keeps the newest jobs in a collapsed list, one row each, and highlights only those shown", () => {
		const jobs = Array.from({ length: 1000 }, (_, index) => ended({ id: `j-${index.toString(16).padStart(4, "0")}` }));
		highlights = 0;
		const rows = plain(render({ display: listDisplay(jobs, NOW) }, "x", { width: 110 }));

		assert.equal(rows.length, PREVIEW_LINES + 1);
		assert.equal(rows[0], "  ... (990 earlier jobs, ctrl+o to expand)");
		assert.match(rows.at(-1) ?? "", /j-03e7  npm run build/);
		assert.equal(highlights, PREVIEW_LINES, "one highlight per shown row, none for the hidden jobs");
		assert.equal(plain(render({ display: listDisplay(jobs, NOW) }, "x", { width: 30 }))[0], "  … 990 earlier · ctrl+o");
	});

	void it("says the job's id and the word job once per view: not again in status, stop or list rows, nor the command twice", () => {
		const long = `echo ${"argument_".repeat(12)}THE_END`;
		const logPath = join(homedir(), ".pi/history/p/artifacts/s/background-command/latest.log");
		const { details, text } = status(job({ command: long, logPath }), logOf(2));
		const words = (rows: readonly string[]) => plain(rows).join(" ");

		for (const expanded of [false, true]) {
			const statusRows = words(render(details, text, { expanded, width: 72 }));

			assert.equal(statusRows.includes("j-1a2b"), false, "status rows leave the id to the header");
			assert.ok(statusRows.split("argument_argument").length <= 2 || !statusRows.includes("…"), "the command once");
			const stopRows = words(render({ display: endedStopDisplay(ended(), undefined, "none", NOW) }, "x", { expanded }));

			assert.equal(stopRows.includes("j-1a2b"), false, "stop rows leave the id to the header");
			assert.equal(/\bjob\b/.test(words(render({ display: listDisplay([ended()], NOW) }, "x", { expanded }))), false);
		}

		const expandedRows = plain(render(details, text, { expanded: true, width: 72 }));

		assert.equal(
			expandedRows.filter((row) => row.includes("echo")).length,
			1,
			"the cut command is not repeated in full",
		);
	});

	void it("says the outcome of a stop of an ended job: nothing to stop only when nothing is left", () => {
		const draw = drawEndedStop;

		assert.deepEqual(draw("none"), ["  ✓ make  nothing to stop · exited 0 after 1m 10s"]);
		assert.deepEqual(draw("gone"), ["  ✓ make  nothing to stop · exited 0 after 1m 10s"]);
		assert.deepEqual(draw("signaled"), [
			"  ✓ make  exited 0 after 1m 10s · ended 1m 0s ago",
			"    ! stopping the 1 process it left behind · SIGTERM now, SIGKILL after 2s",
		]);
		assert.ok(
			draw("signaled", true).includes(
				"    ! stopping the 1 process it left behind · SIGTERM now, SIGKILL after 2s · pid 4243",
			),
		);
		assert.deepEqual(draw("unconfirmed"), [
			"  ✓ make  exited 0 after 1m 10s · ended 1m 0s ago",
			"    ! ps could not confirm what its group still holds · nothing signaled",
		]);
	});

	void it("counts one hidden line in the singular", () => {
		const { details, text } = status(job(), logOf(11));

		assert.ok(plain(render(details, text)).some((row) => row.includes("(1 earlier line,")));
		assert.deepEqual(plain(call({ action: "status", id: "j-1", tail: 1 })), ["▸ Job status j-1 · last 1 line"]);
	});

	void it("reads each call argument on its own and escapes tabs and newlines in single-line fields", () => {
		assert.deepEqual(plain(call({ action: "status", id: "j-1", tail: null })), ["▸ Job status j-1"]);
		assert.deepEqual(plain(call({ action: "status" })), ["▸ Jobs"]);
		assert.deepEqual(plain(call({})), ["▸ Background job"]);
		assertRowsSafe(call({ action: "stop", id: "ok\tthere\nnext" }), 100);
		assert.deepEqual(plain(call({ action: "start", command: "make", timeout: 600 })), [
			"▸ Start job  make · time limit 10m 0s",
		]);

		const odd = join(homedir(), "logs\tand\nlines", "j-1a2b.log");

		const rows = render(
			{ display: statusDisplay(job({ logPath: odd }), { lines: ["ok"], more: false }, NOW) },
			"x\nok",
			{
				expanded: true,
				width: 40,
			},
		);

		assertRowsSafe(rows, 40);
		assert.ok(plain(rows).join("").includes("logs\\tand\\nlines"), "the path's tab and newline are shown escaped");
	});

	void it("reads an empty list as none started", () => {
		assert.deepEqual(plain(render({ display: listDisplay([], NOW) }, "No job was started in this session.")), [
			"  none started in this session",
		]);
	});

	void it("starts with the job's row and pid, and shows a record warning marked as one", () => {
		const display = startDisplay(job({ recordError: "EACCES" }), NOW);
		const rows = plain(render({ display }, "x"));

		assert.equal(rows[0], "  ⏵ j-1a2b · pid 4242");
		assert.equal(rows[1], "    ! a crash of this session would not find the job");
		assert.equal(
			plain(render({ display }, "x", { expanded: true }))[1],
			"    ! a crash of this session would not find the job · EACCES",
		);
	});

	void it("puts a start command's hint in the code's column", () => {
		const rows = plain(call({ action: "start", command: logOf(15).join(" &&\n") }, 100));
		const at = rows.findIndex((row) => hintRows([row]).length > 0);

		assert.equal(rows[at], "  ... (5 more lines, ctrl+o to expand)");
		assert.equal(indentOf(rows[at]), indentOf(rows[at - 1]));
	});

	void it("shows warnings, then notes, then the log, in a status and an exit box alike", () => {
		const members = [4243, 4244].map((pid) => ({ pid, startedAt: 1 }));
		const done = ended({ leftovers: { kind: "processes", members }, logCuts: 3 });
		const { details, text } = status(done, ["done"]);
		const exit = exitOf(done, ["done"]);

		for (const expanded of [false, true]) {
			const shown = [
				plain(render(details, text, { expanded })),
				plain(exitRenderer()(exit.details, exit.content, expanded)),
			];

			for (const rows of shown) {
				const [warning, note, log] = orderOf(rows);

				assert.ok(warning >= 0 && warning < note && note < log, rows.join("|"));
			}
		}
	});

	void it("lets no escape sequence from a command or a log line reach the screen", () => {
		const log = [`${ESC}[32m✓${ESC}[0m parses a config`, "progress 10%\rprogress 100%", HOSTILE];
		const { details, text } = status(job({ command: HOSTILE }), log);
		const exit = exitOf(ended({ command: HOSTILE }), log);

		const views = [
			render(details, text, { expanded: true }),
			call({ action: "start", command: HOSTILE }),
			exitRenderer()(exit.details, exit.content, true),
		];

		for (const rows of views) assertRowsSafe(rows, 100);
		assert.ok(plain(views[0]).includes("    ✓ parses a config"));
		assert.ok(plain(views[0]).includes("    progress 100%"));
	});

	void it("draws an exit message from its own facts: unexpected details never fall back to Markdown", () => {
		const draw = exitRenderer();
		const literal = `**brackets** and $a+$b ${ESC}[35mSAMPLE${ESC}[0m`;
		const header = { id: "j-old", state: "exited", exitCode: 1, logPath: "/x.log" };

		for (const details of [header, { ...header, display: { ok: null } }, undefined]) {
			const rows = draw(details, `first\n${literal}`);

			assert.ok(plain(rows).some((row) => row.includes("**brackets** and $a+$b SAMPLE")));
			assert.equal(
				rows.some((row) => row.includes(`${ESC}[35m`)),
				false,
			);
		}

		const lying = { ...exitOf(ended({ exitCode: 1 }), []).details };
		lying.display = { ...lying.display, ok: true, outcome: "exited 0 after 1s" };

		assert.ok(plain(draw(lying, "x")).some((row) => row.includes("✗ job j-1a2b — exited 1")));
		assert.ok(plain(draw(undefined, "x")).some((row) => row.includes("· background job — ended")));
	});

	void it("paints the exit message green for exit 0, red for anything else, a stopped job included, and neutral without readable details", () => {
		const draw = exitRenderer(PAINTED);
		const ok = exitOf(ended(), ["ok"]);

		assert.equal(backgroundOf(draw(ok.details, ok.content)), "success");

		for (const done of [
			ended({ exitCode: 1 }),
			ended({ exitCode: null, signal: "SIGKILL" }),
			ended({ state: "stopped", exitCode: null }),
			ended({ state: "timed-out", exitCode: null }),
			ended({ state: "failed", exitCode: undefined, error: "spawn bash ENOENT" }),
		]) {
			const failed = exitOf(done, []);

			assert.equal(backgroundOf(draw(failed.details, failed.content)), "error", done.state);
		}

		assert.equal(backgroundOf(draw(undefined, "x")), "neutral");
	});

	void it("keeps the command to one row in a collapsed exit message, also when its first line fills the row", () => {
		for (const width of [20, 40, 72]) {
			const exit = exitOf(ended({ command: `${"x".repeat(width)}\nsecond\nthird` }), ["ok"]);
			const rows = exitRenderer()(exit.details, exit.content, false, width);

			assertRowsSafe(rows, width);
			const body = exitBody(plain(rows));

			assert.equal(body.length, 1, body.join("|"));
			assert.match(body[0], /x…$/);
		}
	});

	void it("keeps a job row's note whole when the first line of a longer command fills the command's room", () => {
		const row = plain(
			render({ display: listDisplay([ended({ command: `${"x".repeat(55)}\nsecond` })], NOW) }, "x", { width: 110 }),
		);

		assert.equal(row.length, 1);
		assert.match(row[0], /x… {2}exited 0 after 1m 10s · ended 1m 0s ago$/);
	});

	void it("shows every log line of an expanded exit message", () => {
		const exit = exitOf(ended(), logOf(30), true);
		const rows = plain(exitRenderer()(exit.details, exit.content, true));

		for (const line of logOf(30)) assert.ok(rows.includes(` ${line}`), line);
		assert.ok(rows.some((row) => row.includes("Log: ~/") && row.endsWith("· has earlier lines")));
	});

	void it("previews a long line as the end of the rows the expanded view draws", () => {
		const cases = [`START${"0123456789".repeat(1000)}END`, `e${"\u0301".repeat(9000)}ZZZ`];

		for (const line of cases) {
			const { details, text } = status(job(), [line]);
			const collapsed = plain(render(details, text, { width: 40 }));
			const expanded = plain(render(details, text, { width: 40, expanded: true }));
			const first = expanded.indexOf("") + 1;
			const log = expanded.slice(first, expanded.indexOf("", first));
			const tail = collapsed.slice(collapsed.length - Math.min(PREVIEW_LINES, log.length));

			assert.deepEqual(tail, log.slice(-PREVIEW_LINES));

			if (log.length > PREVIEW_LINES) {
				assert.match(
					collapsed[collapsed.length - PREVIEW_LINES - 1],
					new RegExp(`(\\(|… )${log.length - PREVIEW_LINES} earlier`),
				);
			}
		}
	});

	void it("keeps a failed start's whole reason in expanded rows and one row collapsed", () => {
		const reason = `${"spawn failure ".repeat(30)}UNIQUE_CAUSE`;
		const failed = ended({ state: "failed", exitCode: undefined, error: reason });

		const views = [
			{ display: statusDisplay(failed, { lines: [], more: false }, NOW) },
			{ display: listDisplay([failed], NOW) },
			{ display: endedStopDisplay(failed, undefined, "none", NOW) },
		];

		for (const details of views) {
			assert.ok(
				plain(render(details, "x", { expanded: true, width: 60 }))
					.join("")
					.includes("UNIQUE_CAUSE"),
			);
			assert.equal(render(details, "x", { width: 60 }).length, 1);
		}
	});

	void it("names a failed start's reason once when the log already ends with it", () => {
		const failed = ended({ state: "failed", exitCode: undefined, error: "permission denied: fixture-only" });
		const log = ["permission denied: fixture-only"];
		const { details, text } = status(failed, log);

		for (const expanded of [false, true]) {
			assert.equal(
				plain(render(details, text, { expanded }))
					.join(" ")
					.split("permission denied").length,
				2,
			);
		}

		const exit = exitOf(failed, log);

		assert.equal(
			plain(exitRenderer()(exit.details, exit.content, true))
				.join(" ")
				.split("permission denied").length,
			2,
		);
	});

	void it("draws an error as one red row and a hint for the rest", () => {
		const rows = plain(render(undefined, "No job j-0000 in this session.\nsecond\nthird", { isError: true }));

		assert.deepEqual(rows, ["  ✗ No job j-0000 in this session.", "  ... (2 more lines, ctrl+o to expand)"]);
	});

	void it("draws a start saved before this view from its details, never its old text", () => {
		const old = { action: "start", id: "j-old", pid: 77, logPath: LOG_PATH };
		const prose = "Started job j-old (pid 77): sleep 9. Log: /x.log. Use status to check on it.";

		assert.deepEqual(plain(render(old, prose)), ["  ⏵ j-old · pid 77"]);
		assert.deepEqual(plain(render(old, prose, { expanded: true })), [
			"  ⏵ j-old · pid 77",
			"",
			"  Log: ~/.pi/history/p/artifacts/s/background-command/j-1a2b.log",
		]);
	});

	void it("keeps the end of any other result saved before this view, with a hint for what it hides", () => {
		const list =
			"j-0d4c ended: exit 0 after 0s: true\nj-1606 ended: exit 1 after 0s: false\nj-d7c2 running for 0s: sleep 9";

		assert.deepEqual(
			plain(render({ action: "status", jobs: ["j-0d4c"] }, list)),
			list.split("\n").map((line) => `  ${line}`),
		);
		const statusText = ["Job j-old ended: exit 0 after 1s. Whole log:", ...logOf(14)].join("\n");
		const rows = plain(render({ action: "status", id: "j-old" }, statusText));

		assert.deepEqual(rows, [
			"  ... (5 earlier lines, ctrl+o to expand)",
			...logOf(14)
				.slice(-10)
				.map((line) => `  ${line}`),
		]);
	});

	void it("titles an old exit message of a job a signal ended", () => {
		const rows = plain(
			exitRenderer()(
				{ id: "j-old", state: "exited", exitCode: null, logPath: "/x.log" },
				"Background job j-old ended by SIGTERM after 3s: sleep 9. Whole log:\nhello",
			),
		);

		assert.ok(rows.includes(" ✗ job j-old — ended by a signal"), rows.join("|"));
	});

	void it("previews a block as the first or last rows of exactly what the expanded view draws, and counts the hidden rows", () => {
		const unit = fc.constantFrom("a", " ", "漢", "👾", "🇨🇦", "e\u0301", "\t", "x".repeat(30), `${ESC}[31m`);
		const line = fc.string({ unit, maxLength: 60 });

		fc.assert(
			fc.property(
				fc.integer({ min: 8, max: 120 }),
				fc.array(line, { minLength: 1, maxLength: 25 }),
				fc.boolean(),
				(width, raw, fromEnd) => {
					const block = {
						lines: raw.map(terminalLogLine),
						keep: fromEnd ? ("end" as const) : ("start" as const),
						style: (shown: string[]) => shown.map((one) => theme.fg("toolOutput", one)),
					};

					const expanded = blockRows(block, paintOf(true, width), width, "  ");
					const collapsed = blockRows(block, paintOf(false, width), width, "  ", true);

					if (expanded.length <= PREVIEW_LINES) {
						assert.deepEqual(collapsed, expanded);

						return;
					}

					const hint = fromEnd ? collapsed[0] : collapsed.at(-1);
					const shown = fromEnd ? collapsed.slice(1) : collapsed.slice(0, -1);

					assert.deepEqual(shown, fromEnd ? expanded.slice(-PREVIEW_LINES) : expanded.slice(0, PREVIEW_LINES));
					assert.match(stripAnsi(hint ?? ""), new RegExp(`(\\(|… )${expanded.length - PREVIEW_LINES} `));
				},
			),
			{ numRuns: 200 },
		);
	});

	void it("tells the operator once on a tool row's title line when Ctrl+O shows more and no count hint does", () => {
		const startArgs = { action: "start", command: "make" };
		const start = { display: startDisplay(job({ command: "make" }), NOW) };
		const running = status(job(), logOf(3));
		const longLog = status(job(), logOf(30));
		const stopArgs = { action: "stop", id: "j-1a2b" };

		const signaled = ended({
			command: "make",
			leftovers: { kind: "processes", members: [{ pid: 4243, startedAt: 1 }] },
		});

		const cut = ended({ command: `echo ${"argument_".repeat(12)}THE_END` });

		assertShortHint(toolRow(startArgs, start, "x"), "a one-line start");
		assert.equal(plain(toolRow(startArgs, start, "x"))[0], `▸ Start job  make${SHORT_HINT}`);
		const block = toolRow({ action: "start", command: "make\nmake test" }, start, "x");

		assertShortHint(block, "a block start");
		assert.equal(plain(block)[0], `▸ Start job${SHORT_HINT}`);
		assertCountOnly(toolRow({ action: "start", command: logOf(15).join(" &&\n") }, start, "x"), "a long start");
		assertShortHint(toolRow({ action: "status", id: "j-1a2b" }, running.details, running.text), "a status");
		assertCountOnly(toolRow({ action: "status", id: "j-1a2b" }, longLog.details, longLog.text), "a long status");
		assertNoHint(toolRow({ action: "status" }, { display: listDisplay([ended()], NOW) }, "x"), "a short list");
		assertShortHint(
			toolRow({ action: "status" }, { display: listDisplay([cut], NOW) }, "x", { width: 60 }),
			"a cut list",
		);
		const many = Array.from({ length: 20 }, (_, index) => ended({ id: `j-${index}` }));

		assertCountOnly(toolRow({ action: "status" }, { display: listDisplay(many, NOW) }, "x"), "a long list");
		assertNoHint(toolRow(stopArgs, { display: stoppingDisplay(job(), NOW) }, "x"), "a stop of a running job");
		assertShortHint(
			toolRow(stopArgs, { display: stoppingDisplay(job({ command: cut.command }), NOW) }, "x", { width: 60 }),
			"a stop of a running job with a cut command",
		);
		assertNoHint(
			toolRow(stopArgs, { display: endedStopDisplay(ended(), undefined, "none", NOW) }, "x"),
			"nothing to stop",
		);
		assertShortHint(
			toolRow(stopArgs, { display: endedStopDisplay(signaled, signaled.leftovers, "signaled", NOW) }, "x"),
			"a stop of an ended job's leftovers",
		);
		assertNoHint(toolRow(stopArgs, undefined, "No job j-0000 in this session.", { isError: true }), "an error");
		assertCountOnly(toolRow(stopArgs, undefined, "No job j-0000.\nsecond", { isError: true }), "a long error");
		const old = { action: "start", id: "j-old", pid: 77, logPath: LOG_PATH };

		assertShortHint(toolRow(startArgs, old, "x"), "an old start");
		assertNoHint(toolRow(startArgs, { action: "start", id: "j-old", pid: 77 }, "x"), "an old start without a log");
		assertNoHint(toolRow({ action: "status" }, { action: "status", jobs: ["j-0d4c"] }, "j-0d4c ended"), "an old list");
	});

	void it("keeps a title's whole text and puts the short hint on the next row, in the title text's column, when both do not fit on one", () => {
		const running = status(job(), logOf(3));

		const row = plain(
			toolRow({ action: "status", id: "j-1a2b", tail: 50 }, running.details, running.text, { width: 40 }),
		);

		assert.deepEqual(row.slice(0, 2), ["▸ Job status j-1a2b · last 50 lines", `  ${SHORT_HINT.trimStart()}`]);

		const short = exitOf(ended(), ["ok"]);
		const box = plain(exitRenderer()(short.details, short.content, false, 40)).filter((line) => line.trim() !== "");

		assert.deepEqual(box.slice(0, 2), [" ✓ job j-1a2b — exited 0 after 1m 10s", ` ${SHORT_HINT.trimStart()}`]);

		const limited = plain(
			toolRow({ action: "start", command: "make", timeout: 600 }, { display: startDisplay(job(), NOW) }, "x", {
				width: 40,
			}),
		);

		assert.equal(limited[0], "▸ Start job · time limit 10m 0s");
		assert.equal(limited[1], `  ${SHORT_HINT.trimStart()}`);
	});

	void it("draws no hint on an expanded tool row, nor before the result arrives", () => {
		const running = status(job(), logOf(3));

		assertNoHint(
			toolRow({ action: "status", id: "j-1a2b" }, running.details, running.text, { expanded: true }),
			"expanded",
		);
		assertNoHint(call({ action: "start", command: "make" }), "a call without its result");
		const old = { action: "start", id: "j-old", pid: 77, logPath: LOG_PATH };

		assertNoHint(toolRow({ action: "start", command: "make" }, old, "x", { expanded: true }), "an expanded old start");
	});

	void it("tells the operator once on an exit box's header when Ctrl+O shows more and no count hint does", () => {
		const draw = exitRenderer();
		const short = exitOf(ended(), ["ok"]);

		assertShortHint(draw(short.details, short.content), "an exit box");
		assert.ok(
			plain(draw(short.details, short.content)).some((row) => row.endsWith(`— exited 0 after 1m 10s${SHORT_HINT}`)),
		);
		assertCountOnly(draw(exitOf(ended(), logOf(30)).details, exitOf(ended(), logOf(30)).content), "a long exit box");
		const { logPath: _, ...noLog } = short.details;

		assertNoHint(draw(noLog, short.content), "an exit box that hides nothing");
		assertNoHint(draw(short.details, short.content, true), "an expanded exit box");
		const old = { id: "j-old", state: "exited", exitCode: 0, logPath: "/x.log" };

		assertNoHint(draw(old, "Background job j-old ended.\nhello"), "an old exit box");
		assertCountOnly(draw(old, logOf(14).join("\n")), "a long old exit box");
	});

	void it("fits every row of every view at any width, bounds collapsed blocks and shows every log line expanded", () => {
		const unit = fc.constantFrom("a", " ", "漢", "👾", "🇨🇦", "e\u0301", "\t", `${ESC}[31m`, "\u0007", "-");
		const line = fc.string({ unit, maxLength: 120 });

		fc.assert(
			fc.property(
				fc.integer({ min: 20, max: 200 }),
				fc.array(line, { minLength: 1, maxLength: 30 }),
				line,
				(width, log, command) => {
					const { details, text } = status(job({ command: `${command}\n${command}` }), log);
					const exit = exitOf(ended({ command }), log);
					const collapsed = render(details, text, { width });
					const expanded = render(details, text, { width, expanded: true });

					const views = [
						collapsed,
						expanded,
						render({ display: listDisplay([job({ command }), ended({ command })], NOW) }, "x", { width }),
						call({ action: "start", command: log.join("\n") }, width),
						call({ action: "start", command: log.join("\n") }, width, true),
						exitRenderer()(exit.details, exit.content, false, width),
						exitRenderer()(exit.details, exit.content, true, width),
					];

					for (const rows of views) assertRowsSafe(rows, width);
					assert.ok(collapsed.length <= 1 + PREVIEW_LINES + 1, `collapsed holds ${collapsed.length} rows`);

					assert.ok(squeeze(plain(expanded)).includes(squeeze(log.map(terminalLogLine))), "every log line expanded");
					assert.ok(
						squeeze(plain(views[6])).includes(squeeze(log.map(terminalLogLine))),
						"every log line in the expanded exit box",
					);

					const stopped = ended({ command, leftovers: { kind: "processes", members: [{ pid: 4243, startedAt: 1 }] } });

					const blocks: Array<(isOpen: boolean) => readonly string[]> = [
						(isOpen) => toolRow({ action: "status", id: "j-1a2b" }, details, text, { width, expanded: isOpen }),
						(isOpen) =>
							toolRow({ action: "status" }, { display: listDisplay([job({ command })], NOW) }, "x", {
								width,
								expanded: isOpen,
							}),
						(isOpen) =>
							toolRow({ action: "start", command }, { display: startDisplay(job({ command }), NOW) }, "x", {
								width,
								expanded: isOpen,
							}),
						(isOpen) =>
							toolRow(
								{ action: "stop", id: command },
								{ display: endedStopDisplay(stopped, stopped.leftovers, "signaled", NOW) },
								"x",
								{ width, expanded: isOpen },
							),
						(isOpen) => exitRenderer()(exit.details, exit.content, isOpen, width),
					];

					for (const block of blocks) {
						const [shut, open] = [block(false), block(true)];

						assertRowsSafe(shut, width);
						assertRowsSafe(open, width);
						assert.equal(expandHints(open), 0, `no hint expanded: ${plain(open).join("|")}`);
						const hides = readable(shut).join("\n") !== readable(open).join("\n");

						assert.equal(expandHints(shut), hides ? 1 : 0, `hides ${hides}: ${plain(shut).join("|")}`);
					}
				},
			),
			{ numRuns: 60 },
		);
	});
});
