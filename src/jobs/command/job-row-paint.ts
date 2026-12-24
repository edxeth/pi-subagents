import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { fitRow, wrapRows } from "./background-preview.ts";
import { shownTitle } from "./job-title.ts";
import type { DisplayJob } from "../../observe/subagent-status-display.ts";
import {
	codeLines,
	icon,
	MIN_HEADER_CALL_WIDTH,
	oneLine,
	type Paint,
	plainCode,
	ROW_CALL_WIDTH,
} from "../../observe/subagent-status-paint.ts";

export interface JobHeadOptions {
	name?: "job" | "id" | "none";
	inline?: boolean;
}

export interface JobHead {
	rows: string[];
	whole: boolean;
}

type ListLayout = { kind: "columns"; column: number; clauses: boolean } | { kind: "stacked"; clauses: boolean };

const NOTE_CLAUSES = " · ";

const FAILED_START = "failed to start";

const GAP = "  ";

const ESC = String.fromCharCode(27);

// WARNING: a title that fits is drawn as it is; only a cut adds the ellipsis, on a grapheme boundary.
export function cutTitle(title: string, cells: number) {
	if (visibleWidth(title) <= cells) return title;

	return truncateToWidth(title, Math.max(1, cells), "…")
		.replaceAll(`${ESC}[0m`, "")
		.replace(/ +…$/, "…");
}

function titleOf(job: DisplayJob) {
	const title = job.title === undefined ? "" : shownTitle(job.title);

	return title === "" ? undefined : title;
}

function idOf(job: DisplayJob, options: JobHeadOptions) {
	return options.name === "none" ? "" : ` (${job.id})`;
}

function leadOf(job: DisplayJob, paint: Paint) {
	return visibleWidth(icon(job.state, paint.theme)) + 1;
}

function clauseOf(note: string) {
	return note.split(NOTE_CLAUSES)[0] ?? note;
}

function commandless(job: DisplayJob) {
	return (job.call.code ?? "").trim() === "";
}

function columnRow(job: DisplayJob, shown: string, id: string, note: string, column: number, paint: Paint) {
	const { theme } = paint;
	const pad = " ".repeat(Math.max(0, column - visibleWidth(shown) - visibleWidth(id)));

	return fitRow(
		`${icon(job.state, theme)} ${theme.fg("toolTitle", shown)}${theme.fg("dim", id)}${pad}${GAP}${theme.fg("dim", note)}`,
		paint.width,
	);
}

// WARNING: README (exec_command) gives this shape: the title on its own rows, then "(id)  note" under it, both indented past the icon.
function stacked(job: DisplayJob, title: string, id: string, note: string, paint: Paint) {
	const { theme, width } = paint;
	const lead = leadOf(job, paint);
	const pad = " ".repeat(Math.min(lead, Math.max(0, width - 1)));
	const room = Math.max(1, width - pad.length);
	const parts = paint.expanded ? wrapRows(title, room) : [cutTitle(title, room)];

	const top = parts.map((part, index) =>
		fitRow(`${index === 0 ? `${icon(job.state, theme)} ` : pad}${theme.fg("toolTitle", part)}`, width),
	);

	const below = `${id.trimStart()}${id === "" || note === "" ? "" : GAP}${note}`;

	if (below === "") return top;

	return [...top, ...wrapRows(theme.fg("dim", below), room).map((row) => `${pad}${row}`)];
}

// WARNING: README (exec_command) gives the order: later note clauses, then the title to 12 cells, then the stacked shape; the id is never cut.
function titledHead(job: DisplayJob, title: string, paint: Paint, options: JobHeadOptions) {
	const { width } = paint;
	const lead = leadOf(job, paint);
	const id = idOf(job, options);
	const whole = commandless(job);
	const cells = visibleWidth(title) + visibleWidth(id);
	const fits = (taken: number, note: string) => lead + taken + GAP.length + visibleWidth(note) <= width;

	const row = (shown: string, note: string) =>
		columnRow(job, shown, id, note, visibleWidth(shown) + visibleWidth(id), paint);

	if (fits(cells, job.note)) return { rows: [row(title, job.note)], whole } satisfies JobHead;

	if (paint.expanded) return { rows: stacked(job, title, id, job.note, paint), whole } satisfies JobHead;
	const first = clauseOf(job.note);

	if (fits(cells, first)) return { rows: [row(title, first)], whole } satisfies JobHead;
	const room = width - lead - visibleWidth(id) - GAP.length - visibleWidth(first);

	if (room >= Math.min(MIN_HEADER_CALL_WIDTH, visibleWidth(title))) {
		return { rows: [row(cutTitle(title, room), first)], whole } satisfies JobHead;
	}

	return { rows: stacked(job, title, id, first, paint), whole } satisfies JobHead;
}

function widest(cells: number[]) {
	return Math.max(0, ...cells);
}

function listNote(job: DisplayJob, paint: Paint) {
	return !paint.expanded && job.note.startsWith(`${FAILED_START}: `) ? FAILED_START : job.note;
}

interface Titled {
	job: DisplayJob;
	title: string;
	id: string;
	note: string;
}

// WARNING: README (exec_command) gives the rule: one layout for every titled row of a list, so the notes line up, also after Ctrl+O.
function listLayout(titled: Titled[], paint: Paint) {
	const { width } = paint;
	const lead = widest(titled.map(({ job }) => leadOf(job, paint)));
	const labels = widest(titled.map(({ title, id }) => visibleWidth(title) + visibleWidth(id)));
	const ids = widest(titled.map(({ id }) => visibleWidth(id)));
	const notes = widest(titled.map(({ note }) => visibleWidth(note)));
	const clauses = widest(titled.map(({ note }) => visibleWidth(clauseOf(note))));
	const fits = (column: number, note: number) => lead + column + GAP.length + note <= width;

	if (fits(labels, notes)) return { kind: "columns", column: labels, clauses: false } satisfies ListLayout;

	if (paint.expanded) return { kind: "stacked", clauses: false } satisfies ListLayout;

	if (fits(labels, clauses)) return { kind: "columns", column: labels, clauses: true } satisfies ListLayout;
	const column = width - lead - GAP.length - clauses;

	if (column - ids >= MIN_HEADER_CALL_WIDTH) return { kind: "columns", column, clauses: true } satisfies ListLayout;
	const under = width - lead;

	return {
		kind: "stacked",
		clauses: titled.some(({ id, note }) => visibleWidth(id.trimStart()) + GAP.length + visibleWidth(note) > under),
	} satisfies ListLayout;
}

export function listHeads(jobs: DisplayJob[], paint: Paint) {
	const options: JobHeadOptions = { name: "id" };

	const titled = jobs.flatMap((job) => {
		const title = titleOf(job);

		return title === undefined ? [] : [{ job, title, id: idOf(job, options), note: listNote(job, paint) }];
	});

	const layout = listLayout(titled, paint);

	return jobs.map((job) => {
		const entry = titled.find((item) => item.job === job);

		if (entry === undefined) return jobHeadParts(job, paint, options);
		const note = layout.clauses ? clauseOf(entry.note) : entry.note;
		const whole = commandless(job);

		if (layout.kind === "stacked") return { rows: stacked(job, entry.title, entry.id, note, paint), whole };
		const shown = cutTitle(entry.title, layout.column - visibleWidth(entry.id));

		return { rows: [columnRow(job, shown, entry.id, note, layout.column, paint)], whole } satisfies JobHead;
	});
}

export function jobHeadParts(job: DisplayJob, paint: Paint, options: JobHeadOptions = {}) {
	const title = titleOf(job);

	if (title !== undefined) return titledHead(job, title, paint, options);
	const { theme } = paint;
	const command = job.call.code ?? "";
	const name = options.name ?? "job";
	const label = name === "none" ? "" : theme.fg("toolTitle", name === "id" ? job.id : `job ${job.id}`);
	const head = label === "" ? icon(job.state, theme) : `${icon(job.state, theme)} ${label}`;
	const gap = label === "" ? " " : GAP;
	const room = Math.min(ROW_CALL_WIDTH, paint.width - visibleWidth(head) - visibleWidth(job.note) - 4);
	const shown = options.inline === false || room < MIN_HEADER_CALL_WIDTH ? "" : oneLine(command, room);
	const inline = shown === "" ? "" : (codeLines(shown, job.call.language, paint)[0] ?? "");
	const lines = plainCode(command);

	return {
		rows: [`${head}${gap}${inline === "" ? "" : `${inline}${GAP}`}${theme.fg("dim", job.note)}`],
		whole: lines.length <= 1 && shown === (lines[0] ?? ""),
	} satisfies JobHead;
}

export function jobHead(job: DisplayJob, paint: Paint, options: JobHeadOptions = {}) {
	return jobHeadParts(job, paint, options).rows;
}

function commandBelow(job: DisplayJob) {
	const command = job.call.code ?? "";

	return titleOf(job) !== undefined ? command.trim() !== "" : command.trimEnd().includes("\n");
}

export function jobCommandRows(job: DisplayJob, paint: Paint) {
	if (!paint.expanded || !commandBelow(job)) return [];

	return codeLines(job.call.code ?? "", job.call.language, paint).map((line) => `  ${line}`);
}
