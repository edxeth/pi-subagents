import { type AgentToolResult, highlightCode, type KeybindingHints, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, visibleWidth } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { formatElapsed } from "../../text/elapsed-format.ts";
import {
	type BackgroundDisplay,
	BackgroundDisplaySchema,
	type BackgroundJobRow,
	type DisplayWarning,
} from "./background-command-display.ts";
import {
	blockRows,
	expandHintText,
	fitRow,
	hangingRows,
	type Hiding,
	hidingOf,
	hintRow,
	needsExpandHint,
	titleRows,
	wrapRows,
} from "./background-preview.ts";
import {
	codeBlock,
	contentText,
	fallbackRows,
	logPathLines,
	logRows,
	noteRows,
	tailLines,
	warningRows,
} from "./job-box-rows.ts";
import { cutTitle, type JobHead, type JobHeadOptions, jobHeadParts, listHeads } from "./job-row-paint.ts";
import { shownTitle } from "../../text/job-title.ts";
import type { DisplayJob } from "../../observe/subagent-status-display.ts";
import {
	codeLines,
	type Highlight,
	icon,
	INLINE_CALL_WIDTH,
	MIN_HEADER_CALL_WIDTH,
	type Paint,
	plainCode,
	PREVIEW_LINES,
} from "../../observe/subagent-status-paint.ts";
import { inlineText, untrustedText } from "../../observe/subagent-status-safe-display.ts";
import { FAILED_TO_START, NO_OUTPUT_YET } from "../log/child-jobs-view.ts";
import { terminalLogLine } from "../log/terminal-log-text.ts";

const PADDING_X = 2;

const INDENT = "  ";

type Hints = Pick<KeybindingHints, "keyHint">;

interface RowState {
	backgroundResultHiding?: (width: number) => Hiding;
}

type CallContext = Hints & Partial<Pick<KeybindingHints, "keyText">> & { expanded?: boolean; state?: RowState };

type ResultContext = Hints & { isError?: boolean; lastComponent?: Component | undefined; state?: RowState };

function cachedLines(draw: (width: number) => string[]) {
	let cached: { width: number; lines: string[] } | undefined;

	return {
		render(width: number) {
			if (cached?.width !== width) cached = { width, lines: draw(width) };

			return cached.lines;
		},
		invalidate() {
			cached = undefined;
		},
	} satisfies Component;
}

export interface BackgroundCallArgs {
	action?: unknown;
	title?: unknown;
	command?: unknown;
	id?: unknown;
	timeout?: unknown;
	tail?: unknown;
}

const Text = Type.String();

const Count = Type.Number();

const DisplayDetailsSchema = Type.Object({ display: BackgroundDisplaySchema });

const OldStartSchema = Type.Object({
	action: Type.Literal("start"),
	id: Type.String(),
	pid: Type.Optional(Type.Number()),
	logPath: Type.Optional(Type.String()),
});

function title(theme: Theme, words: string) {
	return `▸ ${theme.fg("toolTitle", theme.bold(words))}`;
}

function subject(theme: Theme, words: string) {
	return theme.fg("accent", theme.bold(inlineText(words)));
}

function hints(theme: Theme, parts: string[]) {
	return parts.length === 0 ? "" : theme.fg("dim", parts.map((part) => ` · ${part}`).join(""));
}

function startCallLines(args: BackgroundCallArgs, paint: Paint, width: number, hintText: string) {
	const { theme } = paint;
	const timeout = Value.Check(Count, args.timeout) && Number.isFinite(args.timeout) ? args.timeout : undefined;
	const limitText = timeout === undefined ? undefined : `time limit ${formatElapsed(timeout)}`;
	const limit = hints(theme, limitText === undefined ? [] : [limitText]);
	const lead = title(theme, "Start job");
	const name = Value.Check(Text, args.title) ? shownTitle(args.title) : "";
	const named = (shown: string) => (shown === "" ? lead : `${lead} ${theme.fg("accent", theme.bold(shown))}`);
	const besideLimit = visibleWidth(named(name)) + visibleWidth(limit) <= width;
	const shownLimit = besideLimit ? limit : "";
	const head = besideLimit ? named(name) : named(cutTitle(name, Math.max(1, width - visibleWidth(lead) - 1)));

	// WARNING: the expanded view always shows the whole title and the time limit; only the collapsed one gives them up.
	const shownHead = paint.expanded ? named(name) : head;
	const shownTail = paint.expanded ? limit : shownLimit;

	const heading = () => {
		if (!paint.expanded) return titleRows(`${shownHead}${shownTail}`, hintText, theme, width, INDENT);
		const rows = hangingRows(shownHead, width, INDENT.length);
		const last = rows.at(-1) ?? "";

		if (limitText === undefined) return rows;

		if (visibleWidth(last) + visibleWidth(limit) <= width) return [...rows.slice(0, -1), `${last}${limit}`];

		return [...rows, fitRow(`${INDENT}${theme.fg("dim", limitText)}`, width)];
	};

	const command = untrustedText(Value.Check(Text, args.command) ? args.command : "");

	if (command.trim() === "") return heading();
	const lines = plainCode(command);

	const room = Math.min(
		INLINE_CALL_WIDTH,
		width - visibleWidth(shownHead) - visibleWidth(shownTail) - 2 - visibleWidth(hintText),
	);

	if (lines.length === 1 && room >= MIN_HEADER_CALL_WIDTH && visibleWidth(lines[0]) <= room) {
		const inline = `${shownHead}  ${codeLines(command, "bash", paint)[0] ?? ""}${shownTail}`;

		return [hintText === "" ? inline : `${inline}${theme.fg("dim", hintText)}`];
	}

	return [...heading(), ...blockRows(codeBlock(command, paint), paint, width, INDENT, true), ""];
}

function callLines(args: BackgroundCallArgs, paint: Paint, width: number, hintText: string) {
	const { theme } = paint;
	const action = Value.Check(Text, args.action) ? args.action : undefined;
	const id = Value.Check(Text, args.id) ? args.id : undefined;

	if (action === "start") return startCallLines(args, paint, width, hintText);
	const row = (text: string) => titleRows(text, hintText, theme, width, INDENT);

	if (action === "status") {
		if (id === undefined) return row(title(theme, "Jobs"));
		const tail = Value.Check(Count, args.tail) && Number.isFinite(args.tail) ? args.tail : undefined;

		return row(
			`${title(theme, "Job status")} ${subject(theme, id)}${hints(theme, tail === undefined ? [] : [`last ${tail} ${tail === 1 ? "line" : "lines"}`])}`,
		);
	}

	if (action === "stop") return row(`${title(theme, "Stop job")}${id === undefined ? "" : ` ${subject(theme, id)}`}`);

	return row(title(theme, "Background job"));
}

export function renderBackgroundCall(
	args: BackgroundCallArgs | undefined,
	theme: Theme,
	context: CallContext,
	highlight: Highlight = highlightCode,
) {
	const expanded = context.expanded ?? false;

	return cachedLines((width) => {
		const rows = (open: boolean, keyHint: Paint["keyHint"], hintText: string) => {
			const paint: Paint = { theme, highlight, expanded: open, keyHint, width: Math.max(1, width - 2 * PADDING_X) };

			return callLines(args ?? {}, paint, width, hintText).map((row) => fitRow(row, width));
		};

		const resultHiding = context.state?.backgroundResultHiding;
		const hintText = context.keyText === undefined ? "" : expandHintText(context.keyText);

		if (expanded || resultHiding === undefined || hintText === "") return rows(expanded, context.keyHint, "");
		const result = resultHiding(width);
		const own = hidingOf((open, keyHint) => rows(open, keyHint, ""), context.keyHint);

		return rows(false, context.keyHint, needsExpandHint(own, result) ? hintText : "");
	});
}

function displayJob(row: BackgroundJobRow) {
	const job: DisplayJob = {
		id: inlineText(row.id),
		state: row.state,
		call: { tool: "job", code: untrustedText(row.command), language: "bash" },
		note: inlineText(row.note),
	};

	if (row.title !== undefined) job.title = row.title;

	return job;
}

function entryRows(job: DisplayJob, head: JobHead, paint: Paint, width: number, options: JobHeadOptions) {
	if (!paint.expanded) return head.rows.map((row) => fitRow(row, width));
	const wrapped = (rows: string[]) => rows.flatMap((row) => wrapRows(row, width));

	if (head.whole || (job.call.code ?? "").trim() === "") return wrapped(head.rows);
	const bare = job.title === undefined ? jobHeadParts(job, paint, { ...options, inline: false }) : head;

	return [...wrapped(bare.rows), ...blockRows(codeBlock(job.call.code ?? "", paint), paint, width, INDENT)];
}

function jobRows(row: BackgroundJobRow, paint: Paint, width: number, options: JobHeadOptions = { name: "none" }) {
	const job = displayJob(row);

	return entryRows(job, jobHeadParts(job, paint, options), paint, width, options);
}

function listEntries(jobs: DisplayJob[], paint: Paint, width: number) {
	const heads = listHeads(jobs, paint);

	return jobs.flatMap((job, index) => entryRows(job, heads[index], paint, width, { name: "id" }));
}

// WARNING: README (exec_command) promises at most PREVIEW_LINES rows of whole entries at the terminal's width, the newest, plus a hint.
function listRows(jobs: BackgroundJobRow[], paint: Paint, width: number) {
	const all = jobs.map(displayJob);

	if (paint.expanded) return listEntries(all, paint, width);

	for (let count = Math.min(all.length, PREVIEW_LINES); count > 0; count--) {
		const rows = listEntries(all.slice(-count), paint, width);
		const hidden = all.length - count;

		if (rows.length <= PREVIEW_LINES || count === 1) {
			return hidden === 0 ? rows : [hintRow(paint, hidden, "earlier jobs", width), ...rows];
		}
	}

	return [];
}

function emptyLog(row: BackgroundJobRow) {
	if (row.note.includes(NO_OUTPUT_YET) || row.note.startsWith(FAILED_TO_START)) return undefined;

	return row.state === "running" ? NO_OUTPUT_YET : "no output";
}

function startRows(
	start: { id: string; state: BackgroundJobRow["state"]; pid: number | undefined; logPath: string | undefined },
	warnings: DisplayWarning[],
	paint: Paint,
	width: number,
) {
	const { theme } = paint;
	const pid = start.pid === undefined ? "" : theme.fg("dim", ` · pid ${start.pid}`);
	const head = `${icon(start.state, theme)} ${theme.fg("toolTitle", inlineText(start.id))}${pid}`;

	return [
		...wrapRows(head, width),
		...warningRows(warnings, paint, width, INDENT),
		...(start.logPath === undefined ? [] : logPathLines(start.logPath, false, paint, width)),
	];
}

function displayLines(display: BackgroundDisplay, text: string, paint: Paint, width: number) {
	const { theme } = paint;

	switch (display.kind) {
		case "start": {
			const start = { id: display.job.id, state: display.job.state, pid: display.pid, logPath: display.logPath };

			return startRows(start, display.warnings, paint, width);
		}

		case "job": {
			const more = display.logMore ?? false;
			const lines = tailLines(text, display.logLines);
			const log = logRows({ lines, more, empty: emptyLog(display.job) }, paint, width, INDENT);

			return [
				...jobRows(display.job, paint, width),
				...warningRows(display.warnings, paint, width, INDENT),
				...noteRows(display.notes, paint, width, INDENT),
				...(paint.expanded && log.length > 0 ? ["", ...log] : log),
				...logPathLines(display.logPath, more && lines.length > 0, paint, width),
			];
		}

		case "list":
			if (display.jobs.length === 0) return [fitRow(theme.fg("muted", "none started in this session"), width)];

			return listRows(display.jobs, paint, width);
		default:
			return [
				...jobRows(display.job, paint, width),
				...warningRows(display.warnings, paint, width, INDENT),
				...noteRows(display.notes, paint, width, INDENT),
			];
	}
}

function errorLines(message: string, paint: Paint, width: number) {
	const { theme } = paint;
	const [first = "", ...rest] = message.split("\n").map(terminalLogLine);

	const head = `${icon("error", theme)} ${theme.fg("error", first)}`;
	const muted = rest.map((line) => theme.fg("muted", line));

	if (paint.expanded) return [head, ...muted].flatMap((line) => wrapRows(line, width));
	const shown = fitRow(head, width);

	if (rest.length === 0 && shown === head) return [shown];

	return [shown, hintRow(paint, rest.length + (shown === head ? 0 : 1), "more lines", width)];
}

function resultLines(result: AgentToolResult<unknown>, paint: Paint, isError: boolean) {
	const { width } = paint;

	if (isError) return errorLines(contentText(result.content), paint, width);

	if (Value.Check(DisplayDetailsSchema, result.details)) {
		return displayLines(result.details.display, contentText(result.content), paint, width);
	}

	if (Value.Check(OldStartSchema, result.details)) {
		const { id, pid, logPath } = result.details;

		return startRows({ id, state: "running", pid, logPath }, [], paint, width);
	}

	return fallbackRows(contentText(result.content), paint, width);
}

interface DrawnResult {
	content: unknown;
	details: unknown;
	expanded: boolean;
	isError: boolean;
	theme: Theme;
	hiding: (width: number) => Hiding;
}

const drawnResults = new WeakMap<Component, DrawnResult>();

function sameView(seen: DrawnResult, view: Omit<DrawnResult, "hiding">) {
	return (
		seen.content === view.content &&
		seen.details === view.details &&
		seen.expanded === view.expanded &&
		seen.isError === view.isError &&
		seen.theme === view.theme
	);
}

export function renderBackgroundResult(
	result: AgentToolResult<unknown>,
	options: { expanded: boolean },
	theme: Theme,
	context: ResultContext,
	highlight: Highlight = highlightCode,
) {
	const isError = context.isError ?? false;
	const view = { content: result.content, details: result.details, expanded: options.expanded, isError, theme };
	const { lastComponent, state } = context;
	const last = lastComponent && drawnResults.get(lastComponent);

	if (last && sameView(last, view)) {
		if (state) state.backgroundResultHiding = last.hiding;

		return lastComponent;
	}

	const draw = (width: number, expanded: boolean, keyHint: Paint["keyHint"]) => {
		const inner = Math.max(1, width - 2 * PADDING_X);
		const paint: Paint = { theme, highlight, expanded, keyHint, width: inner };
		const pad = width > 2 * PADDING_X ? " ".repeat(PADDING_X) : "";

		return resultLines(result, paint, isError).map((row) => fitRow(`${pad}${row}`, width));
	};

	const component = cachedLines((width) => draw(width, options.expanded, context.keyHint));
	let measured: { width: number; hiding: Hiding } | undefined;

	const hiding = (width: number) => {
		if (measured?.width !== width) {
			measured = { width, hiding: hidingOf((expanded, keyHint) => draw(width, expanded, keyHint), context.keyHint) };
		}

		return measured.hiding;
	};

	drawnResults.set(component, { ...view, hiding });

	if (state) state.backgroundResultHiding = hiding;

	return component;
}
