import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { shownTitle } from "../command/job-title.ts";
import { fitLine } from "../../manager/render-helpers.ts";
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Highlight, icon } from "../../observe/subagent-status-paint.ts";
import type { DisplayState } from "../../observe/subagent-status-display.ts";
import { ageText, jobStateLine, jobTime } from "./job-facts.ts";
import { inlinePlain, multilinePlain } from "../../text/jobs-plain-text.ts";
import type { LogSnapshot, NewOutput } from "./jobs-source.ts";
import { isRunning, type JobGroup, jobKey, type KeyHint, type ListedJob } from "./jobs-tree.ts";

const ESC = String.fromCharCode(27);

const RESET = `${ESC}[0m`;

// WARNING: DESIGN.md "spacing": the time column is 8 cells, right-aligned, with a 1-cell right margin; a time limit (`34s of 30m 0s`) widens it for every row.
const TIME_CELLS = 8;

const INDENT_PER_DEPTH = 2;

// WARNING: DESIGN.md "Job view": a command shows at most 2 lines until ctrl+o.
const COMMAND_LINES_MAX = 2;

// WARNING: "   $ " before a command row and one column of right margin after it: a wrapped row never touches the frame.
const COMMAND_INSET = 6;

// WARNING: README (/jobs overlay): a result line wraps to at most this many rows.
const RESULT_ROWS_MAX = 2;

const HINT_SEPARATOR = "  ·  ";

export interface JobsPaint {
	theme: Theme;
	highlight: Highlight;
	now: number;
}

function pad(text: string, width: number) {
	return text + " ".repeat(Math.max(0, width - visibleWidth(text)));
}

export function cut(text: string, width: number) {
	return truncateToWidth(text, Math.max(0, width), "…").replaceAll(RESET, "");
}

function clip(text: string, width: number) {
	return truncateToWidth(text, Math.max(0, width), "").replaceAll(RESET, "");
}

function selectedRow(text: string, width: number, theme: Theme) {
	const marker = theme.bg("selectedBg", "X");
	const open = marker.slice(0, marker.indexOf("X"));
	const row = fitLine(text, width).replaceAll(RESET, `${RESET}${open}`).replaceAll(`${ESC}[49m`, open);

	return `${open}${row}${ESC}[49m`;
}

function displayState(job: ListedJob) {
	if (job.state === "running") return "running" satisfies DisplayState;

	return job.state === "exited" && job.exitCode === 0
		? ("ok" satisfies DisplayState)
		: ("error" satisfies DisplayState);
}

export function jobIcon(job: ListedJob, theme: Theme) {
	if (job.state === "running" && !isRunning(job)) return theme.fg("muted", "?");

	return job.state === "stopped" ? theme.fg("muted", "■") : icon(displayState(job), theme);
}

function commandHead(command: string) {
	return inlinePlain(command.split("\n").find((line) => line.trim() !== "") ?? command);
}

export function jobName(job: ListedJob) {
	return job.title === undefined ? commandHead(job.command) : shownTitle(job.title);
}

function ownerHeading(group: JobGroup, width: number, theme: Theme) {
	const { owner } = group;

	if (owner.kind === "own") return fitLine(` ${theme.fg("muted", "this session")}`, width);
	const agent = owner.agent === undefined ? "" : theme.fg("dim", ` · ${inlinePlain(owner.agent)}`);
	const known = owner.lastKnown === undefined ? "" : theme.fg("dim", " · last known");

	return fitLine(
		`${" ".repeat(1 + owner.depth * INDENT_PER_DEPTH)}${theme.bold(theme.fg("text", inlinePlain(owner.name)))}${agent}${known}`,
		width,
	);
}

// WARNING: a foreground call is marked on its row, so it never reads as a job.
const FOREGROUND_MARK = "fg ";

function jobLabel(job: ListedJob, cells: number, theme: Theme) {
	if (job.foreground !== undefined) {
		const mark = cut(FOREGROUND_MARK, cells);

		return `${theme.fg("warning", mark)}${theme.fg("dim", cut(commandHead(job.command), cells - visibleWidth(mark)))}`;
	}

	if (job.title === undefined) return theme.fg("dim", cut(commandHead(job.command), cells));
	const title = cut(shownTitle(job.title), cells);

	return isRunning(job) ? theme.fg("text", title) : theme.fg("muted", title);
}

function timeText(job: ListedJob, now: number) {
	return job.state === "running" && !isRunning(job) ? "?" : jobTime(job, now);
}

function jobRow(job: ListedJob, width: number, selected: boolean, paint: JobsPaint, timeCells: number) {
	const { theme } = paint;
	const depth = job.owner.kind === "own" ? 0 : job.owner.depth;
	const pointer = selected ? theme.fg("accent", "▌") : " ";
	const lead = `${pointer}${" ".repeat(1 + depth * INDENT_PER_DEPTH)}${jobIcon(job, theme)} `;
	const room = width - visibleWidth(lead) - timeCells - 2;
	const time = theme.fg("dim", timeText(job, paint.now).padStart(timeCells));
	const row = `${pad(lead + jobLabel(job, room, theme), width - timeCells - 1)}${time} `;

	return selected ? selectedRow(row, width, theme) : fitLine(row, width);
}

interface TreeRows {
	lines: string[];
	rows: Map<string, number>;
}

export function treeRows(groups: readonly JobGroup[], selected: string | undefined, width: number, paint: JobsPaint) {
	const lines: string[] = [];
	const rows = new Map<string, number>();
	const times = groups.flatMap((group) => group.jobs.map((job) => visibleWidth(timeText(job, paint.now))));
	const timeCells = Math.max(TIME_CELLS, ...times);

	for (const group of groups) {
		lines.push(ownerHeading(group, width, paint.theme));

		for (const job of group.jobs) {
			rows.set(jobKey(job), lines.length);
			lines.push(jobRow(job, width, jobKey(job) === selected, paint, timeCells));
		}
	}

	return { lines, rows } satisfies TreeRows;
}

export function hintRows(hints: readonly KeyHint[], width: number, theme: Theme) {
	const rows: string[] = [];
	let row = "";
	let rowWidth = 0;

	for (const hint of hints) {
		// WARNING: a hint without a key says why an action is not offered.
		const plain = hint.key === "" ? hint.action : `${hint.key} ${hint.action}`;

		const shown =
			hint.key === ""
				? theme.fg("dim", hint.action)
				: `${theme.fg("accent", hint.key)} ${theme.fg("dim", hint.action)}`;

		const gap = row === "" ? 0 : HINT_SEPARATOR.length;

		if (row !== "" && 1 + rowWidth + gap + visibleWidth(plain) > width) {
			rows.push(fitLine(` ${row}`, width));
			row = shown;
			rowWidth = visibleWidth(plain);
			continue;
		}

		row = row === "" ? shown : `${row}${theme.fg("muted", HINT_SEPARATOR)}${shown}`;
		rowWidth += gap + visibleWidth(plain);
	}

	if (row !== "") rows.push(fitLine(` ${row}`, width));

	return rows;
}

export function resultRows(text: string, tone: "success" | "error" | "muted", width: number, theme: Theme) {
	const rows = wrapTextWithAnsi(inlinePlain(text), Math.max(1, width - 2));
	const kept = rows.slice(0, RESULT_ROWS_MAX);

	if (rows.length > RESULT_ROWS_MAX) {
		const last = kept.length - 1;

		kept[last] = `${clip(kept[last] ?? "", width - 3)}…`;
	}

	return kept.map((row) => fitLine(` ${theme.fg(tone, row)}`, width));
}

export function frameLines(
	width: number,
	right: string,
	body: readonly string[],
	footer: readonly string[],
	theme: Theme,
) {
	const rule = theme.fg("accent", "─".repeat(width));
	const head = ` ${theme.bold(theme.fg("accent", "Jobs"))}`;
	const tail = right === "" ? "" : `${theme.fg("dim", cut(right, Math.max(1, width - 8)))} `;
	const title = `${pad(head, width - visibleWidth(tail))}${tail}`;
	const blank = " ".repeat(width);

	return [rule, fitLine(title, width), blank, ...body.map((line) => fitLine(line, width)), blank, ...footer, rule];
}

export interface LogScroll {
	following: boolean;
	top: number;
	// WARNING: the log as it was when the operator scrolled away from its end, drawn until End or the bottom resumes following.
	frozen: LogSnapshot | undefined;
	// WARNING: what arrived since the pause, counted by the overlay on every read of the log, not from the window drawn.
	fresh: NewOutput;
	expanded: boolean;
}

export function freshScroll() {
	return {
		following: true,
		top: 0,
		frozen: undefined,
		fresh: { lines: 0, exact: true },
		expanded: false,
	} satisfies LogScroll;
}

export interface JobView {
	lines: string[];
	natural: number;
	commandLong: boolean;
	rows: number;
	room: number;
	top: number;
}

function commandRows(job: ListedJob, width: number, expanded: boolean, paint: JobsPaint) {
	const room = Math.max(1, width - COMMAND_INSET);

	const rows = paint
		.highlight(multilinePlain(job.command.replace(/\n+$/, "")), "bash")
		.flatMap((line) => wrapTextWithAnsi(line, room));

	const long = rows.length > COMMAND_LINES_MAX;
	const commandCut = !expanded && long;
	const kept = commandCut ? rows.slice(0, COMMAND_LINES_MAX) : rows;

	if (commandCut) {
		const last = kept.length - 1;

		kept[last] = `${clip(kept[last] ?? "", room - 1)}${paint.theme.fg("dim", "…")}`;
	}

	return {
		rows: kept.map((row, index) => `   ${index === 0 ? paint.theme.fg("dim", "$ ") : "  "}${row}`),
		long,
	};
}

// WARNING: an untitled job's command is its title: cut to the same 2 rows as a command, and whole with ctrl+o, so a long one never buries the log.
function untitledRows(job: ListedJob, width: number, expanded: boolean, paint: JobsPaint) {
	const { theme } = paint;
	const room = Math.max(1, width - 4);

	const rows = multilinePlain(job.command.trim())
		.split("\n")
		.flatMap((line) => wrapTextWithAnsi(line, room));

	const long = rows.length > COMMAND_LINES_MAX;
	const kept = !expanded && long ? rows.slice(0, COMMAND_LINES_MAX) : rows;

	if (!expanded && long) {
		const last = kept.length - 1;

		kept[last] = `${clip(kept[last] ?? "", room - 1)}…`;
	}

	return {
		rows: kept.map(
			(line, index) => ` ${index === 0 ? `${jobIcon(job, theme)} ` : "  "}${theme.bold(theme.fg("text", line))}`,
		),
		long,
	};
}

export function commandIsLong(job: ListedJob, width: number, paint: JobsPaint) {
	return job.title === undefined
		? untitledRows(job, width, false, paint).long
		: commandRows(job, width, false, paint).long;
}

function pausedState(fresh: NewOutput, theme: Theme) {
	if (!fresh.exact) return `${theme.fg("warning", "paused")}${theme.fg("dim", " · new output")}`;

	return `${theme.fg("warning", "paused")}${fresh.lines > 0 ? theme.fg("dim", ` · ${fresh.lines} new`) : ""}`;
}

function ruleState(job: ListedJob, scroll: LogScroll, theme: Theme) {
	if (job.foreground !== undefined) return theme.fg("warning", "foreground");

	if (job.state === "running" && !isRunning(job)) return theme.fg("muted", "last known");

	if (job.state === "running") {
		if (job.stopping) return theme.fg("warning", "stopping…");

		if (!scroll.following) return pausedState(scroll.fresh, theme);

		return theme.fg("accent", "● live");
	}

	if (job.state === "stopped") return theme.fg("muted", "stopped");

	if (job.state === "exited" && job.exitCode === 0) return theme.fg("success", "exit 0");

	if (job.state === "exited" && job.exitCode !== null && job.exitCode !== undefined)
		return theme.fg("error", `exit ${job.exitCode}`);

	return theme.fg("error", job.state === "timed-out" ? "timed out" : job.state === "failed" ? "failed" : "ended");
}

function outputRule(right: string, width: number, theme: Theme) {
	const left = `${theme.fg("borderMuted", "─── ")}${theme.fg("muted", "output")} `;
	const fill = Math.max(2, width - visibleWidth(left) - visibleWidth(right) - 2);

	return `${left}${theme.fg("borderMuted", "─".repeat(fill))} ${right} `;
}

const wrapped = new WeakMap<LogSnapshot, { width: number; rows: string[] }>();

// WARNING: wrapped rows are kept per snapshot and width: a repaint for a key or a clock tick never rewraps a 64 KiB window.
function logRows(log: LogSnapshot, width: number, theme: Theme) {
	const kept = wrapped.get(log);

	if (kept?.width === width) return kept.rows;
	const room = Math.max(1, width - 2);

	const rows =
		log.kind === "unavailable"
			? [` ${theme.fg("dim", cut(`log unavailable: ${inlinePlain(log.reason)}`, room))}`]
			: [
					...(log.earlier ? [` ${theme.fg("dim", cut("earlier lines are in the log file", room))}`] : []),
					...log.lines.flatMap((line) => {
						const plain = inlinePlain(line);
						const parts = plain === "" ? [""] : wrapTextWithAnsi(plain, room);

						return parts.map((part) => ` ${theme.fg("toolOutput", part)}`);
					}),
				];

	wrapped.set(log, { width, rows });

	return rows;
}

function metaLine(job: ListedJob, now: number) {
	if (job.state === "running" && !isRunning(job) && job.owner.kind === "member") {
		return [job.id, job.owner.lastKnown ?? ""].map(inlinePlain).join(" · ");
	}

	if (job.foreground !== undefined) {
		const where = job.foreground.nested ? "foreground bash call in a script" : "foreground bash call";

		return [where, jobStateLine(job, now)].map(inlinePlain).join(" · ");
	}

	const parts = [job.id, jobStateLine(job, now)];

	if (job.state !== "running" && job.endedAt !== undefined) parts.push(ageText(job.endedAt, now));

	return parts.map(inlinePlain).join(" · ");
}

function titleRows(title: string, job: ListedJob, width: number, theme: Theme) {
	return wrapTextWithAnsi(title, Math.max(1, width - 4)).map(
		(line, index) => ` ${index === 0 ? `${jobIcon(job, theme)} ` : "  "}${theme.bold(theme.fg("text", line))}`,
	);
}

function metaRows(job: ListedJob, width: number, paint: JobsPaint) {
	const rows = wrapTextWithAnsi(metaLine(job, paint.now), Math.max(1, width - 4));

	return [...rows.map((line) => `   ${paint.theme.fg("dim", line)}`), ""];
}

function headRows(job: ListedJob, width: number, expanded: boolean, paint: JobsPaint) {
	if (job.title === undefined) {
		const untitled = untitledRows(job, width, expanded, paint);

		return { head: [...untitled.rows, ...metaRows(job, width, paint)], commandLong: untitled.long };
	}

	const command = commandRows(job, width, expanded, paint);
	const title = titleRows(shownTitle(job.title), job, width, paint.theme);

	return { head: [...title, ...metaRows(job, width, paint), ...command.rows, ""], commandLong: command.long };
}

// WARNING: DESIGN.md "Job view": collapsed, the head stays and the log scrolls under it; with ctrl+o the whole view (command, rule, log) scrolls as one document.
export function jobViewLines(
	job: ListedJob,
	latest: LogSnapshot,
	width: number,
	height: number,
	scroll: LogScroll,
	paint: JobsPaint,
) {
	const { theme } = paint;
	const shownLog = scroll.following ? latest : (scroll.frozen ?? latest);
	const { head, commandLong } = headRows(job, width, scroll.expanded, paint);
	const log = logRows(shownLog, width, theme);

	head.push(outputRule(ruleState(job, scroll, theme), width, theme));

	const natural = head.length + log.length;

	if (scroll.expanded) {
		const doc = [...head, ...log];
		const maxTop = Math.max(0, doc.length - height);
		const top = scroll.following ? maxTop : Math.min(scroll.top, maxTop);

		return {
			lines: doc.slice(top, top + height).map((line) => fitLine(line, width)),
			natural,
			commandLong,
			rows: doc.length,
			room: height,
			top,
		} satisfies JobView;
	}

	const room = Math.max(1, height - head.length);
	const maxTop = Math.max(0, log.length - room);
	const top = scroll.following ? maxTop : Math.min(scroll.top, maxTop);
	const body = [...head, ...log.slice(top, top + room)].slice(0, height);

	return {
		lines: body.map((line) => fitLine(line, width)),
		natural,
		commandLong,
		rows: log.length,
		room,
		top,
	} satisfies JobView;
}
