import { getLanguageFromPath, type KeybindingHints, type Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { isHighSurrogate, isLowSurrogate } from "./document-pages.ts";

export const CUT_NOTE = "… cut: the More call below reads on from here";

export type DisplayState = "running" | "ok" | "error" | "none";

export interface DisplayCall {
	tool: string;
	code?: string | undefined;
	language?: string | undefined;
	path?: string | undefined;
	text?: string | undefined;
}

export const PREVIEW_LINES = 10;

export const ROW_CALL_WIDTH = 56;

export const INLINE_CALL_WIDTH = 80;

export const MIN_HEADER_CALL_WIDTH = 12;

export const TAB = "   ";

const ESC = String.fromCharCode(27);

// WARNING: a stand-in for the cut marker among escaped lines; escaped text never holds a NUL, so it cannot collide.
const CUT_ROW = "\u0000cut";

export type Highlight = (code: string, language: string) => string[];

export interface Paint {
	theme: Theme;
	highlight: Highlight;
	expanded: boolean;
	keyHint: KeybindingHints["keyHint"];
	width: number;
}

export function icon(state: DisplayState, theme: Theme) {
	switch (state) {
		case "running":
			return theme.fg("accent", "⏵");
		case "ok":
			return theme.fg("success", "✓");
		case "error":
			return theme.fg("error", "✗");
		default:
			return theme.fg("dim", "·");
	}
}

export function hint(paint: Paint, hidden: number, noun: string) {
	const { theme } = paint;

	const counted = hidden === 1 ? noun.replace(/\b(line|job)s\b/, "$1") : noun;

	return `${theme.fg("muted", `... (${hidden} ${counted},`)} ${paint.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`;
}

export interface Bound<T> {
	plainOf: (item: T) => string[];
	styleOf: (items: T[]) => string[];
	clip?: (item: T, rows: number, fromEnd: boolean, width: number) => T;
	keep?: "start" | "end";
	indent?: string;
}

export function rowsOf(lines: string[], width: number) {
	return lines.flatMap((line) => wrapTextWithAnsi(line, width));
}

export function bounded<T>(items: T[], bound: Bound<T>, paint: Paint, limit = PREVIEW_LINES) {
	const indent = bound.indent ?? "";
	const width = Math.max(1, paint.width - visibleWidth(indent));
	const wrap = (lines: string[]) => rowsOf(lines, width).map((row) => `${indent}${row}`);

	if (paint.expanded) return { rows: wrap(bound.styleOf(items)), hidden: 0 };
	const counts = items.map((item) => rowsOf(bound.plainOf(item), width).length);
	const total = counts.reduce((sum, count) => sum + count, 0);

	if (total <= limit) return { rows: wrap(bound.styleOf(items)), hidden: 0 };

	if (limit <= 0) return { rows: [], hidden: total };
	const fromEnd = bound.keep === "end";
	let taken = 0;
	let count = 0;

	while (taken < limit) {
		taken += counts[fromEnd ? items.length - 1 - count : count];
		count++;
	}

	const shown = fromEnd ? items.slice(items.length - count) : items.slice(0, count);
	const over = taken - limit;
	const edge = fromEnd ? 0 : shown.length - 1;

	if (over > 0 && bound.clip)
		shown[edge] = bound.clip(shown[edge], counts[fromEnd ? items.length - count : count - 1] - over, fromEnd, width);
	const rows = wrap(bound.styleOf(shown));

	return {
		rows: fromEnd ? rows.slice(-limit) : rows.slice(0, limit),
		hidden: total - limit,
	};
}

// WARNING: a row holds at most width chars plus its break space; a shorter clip changes the visible rows.
export function clipLine(line: string, rows: number, fromEnd: boolean, width: number) {
	const chars = (rows + 1) * (width + 1);

	if (line.length <= chars) return line;

	if (!fromEnd) {
		const end = isHighSurrogate(line.charCodeAt(chars - 1)) ? chars - 1 : chars;

		return line.slice(0, end);
	}

	const start = line.length - chars;

	return line.slice(isLowSurrogate(line.charCodeAt(start)) ? start + 1 : start);
}

export function preview<T>(items: T[], bound: Bound<T>, paint: Paint) {
	const { rows, hidden } = bounded(items, bound, paint);

	if (hidden === 0) return rows;

	return bound.keep === "end"
		? [hint(paint, hidden, "earlier lines"), ...rows]
		: [...rows, hint(paint, hidden, "more lines")];
}

function withCut(lines: string[], cutAt: number | undefined) {
	if (cutAt === undefined) return lines;
	const at = Math.min(cutAt, lines.length);

	return [...lines.slice(0, at), CUT_ROW, ...lines.slice(at)];
}

export function plainRow(line: string) {
	return [line === CUT_ROW ? CUT_NOTE : line];
}

export function styledPreview(lines: string[], paint: Paint) {
	return preview(lines, { plainOf: (line) => [line], styleOf: (shown) => shown, clip: clipLine }, paint);
}

export function plainCode(code: string) {
	return code.replace(/\r/g, "").replace(/\t/g, TAB).trimEnd().split("\n");
}

export function codeLines(code: string, language: string | undefined, paint: Paint) {
	const text = plainCode(code).join("\n");

	return language === undefined
		? text.split("\n").map((line) => paint.theme.fg("toolOutput", line))
		: paint.highlight(text, language);
}

export function styleCode(shown: string[], language: string | undefined, paint: Paint) {
	const rows: string[] = [];
	let group: string[] = [];

	const flush = () => {
		if (group.length > 0) rows.push(...codeLines(group.join("\n"), language, paint));
		group = [];
	};

	for (const line of shown) {
		if (line !== CUT_ROW) group.push(line);
		else {
			flush();
			rows.push(paint.theme.fg("muted", CUT_NOTE));
		}
	}

	flush();

	return rows;
}

export function codePreview(
	code: string,
	language: string | undefined,
	paint: Paint,
	keep: "start" | "end" = "start",
	cutAt?: number,
) {
	return preview(
		withCut(plainCode(code), cutAt),
		{ plainOf: plainRow, styleOf: (shown) => styleCode(shown, language, paint), keep, clip: clipLine },
		paint,
	);
}

export function textPreview(
	lines: string[],
	color: Parameters<Theme["fg"]>[0],
	paint: Paint,
	keep: "start" | "end" = "start",
	indent = "",
	cutAt?: number,
) {
	const plain = withCut(
		lines.map((line) => line.replace(/\t/g, TAB)),
		cutAt,
	);

	return preview(
		plain,
		{
			plainOf: plainRow,
			styleOf: (shown) =>
				shown.map((line) => (line === CUT_ROW ? paint.theme.fg("muted", CUT_NOTE) : paint.theme.fg(color, line))),
			keep,
			indent,
			clip: clipLine,
		},
		paint,
	);
}

export function callLanguage(call: DisplayCall) {
	return call.language ?? (call.path === undefined ? undefined : getLanguageFromPath(call.path));
}

export function oneLine(text: string, width: number) {
	const first = (text.split("\n")[0] ?? "").replace(/\t/g, TAB);
	const more = first !== text.trimEnd().replace(/\t/g, TAB);
	// WARNING: truncateToWidth adds full resets around its ellipsis, and a reset ends the row's background in a box.
	const fit = (cells: number) => truncateToWidth(first, Math.max(0, cells), "…").replaceAll(`${ESC}[0m`, "");

	if (!more) return fit(width);
	const cut = fit(width - 2);

	return cut === first ? `${first} …` : cut;
}

export function plainInlineCall(call: DisplayCall, width: number) {
	if (call.code !== undefined && call.path === undefined) return oneLine(call.code, width);

	if (call.path !== undefined) return truncateToWidth(call.path, width, "…");

	return oneLine(call.text ?? "", width);
}

export function inlineCall(call: DisplayCall, width: number, paint: Paint) {
	const { theme } = paint;
	const plain = plainInlineCall(call, width);

	if (call.code !== undefined && call.path === undefined) return codeLines(plain, callLanguage(call), paint)[0] ?? "";

	return call.path === undefined ? theme.fg("muted", plain) : theme.fg("accent", plain);
}
