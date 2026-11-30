import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { hint, type Paint, PREVIEW_LINES } from "./subagent-status-paint.ts";

const ESC = String.fromCharCode(27);

export interface Block {
	lines: string[];
	keep: "start" | "end";
	style: (lines: string[]) => string[];
}

export function fitRow(row: string, width: number) {
	if (visibleWidth(row) <= width) return row;

	return truncateToWidth(row, Math.max(1, width), "…").replaceAll(`${ESC}[0m`, "");
}

export function wrapRows(line: string, width: number) {
	if (line === "") return [""];

	return wrapTextWithAnsi(line, Math.max(1, width)).map((row) => fitRow(row, width));
}

export function hintRow(paint: Paint, hidden: number, noun: string, width: number) {
	const full = hint(paint, hidden, noun);

	if (visibleWidth(full) <= width) return full;
	const short = noun.split(" ")[0] ?? noun;

	const compact =
		`${paint.theme.fg("muted", `… ${hidden} ${short} ·`)} ${paint.keyHint("app.tools.expand", "")}`.trimEnd();

	return fitRow(compact, width);
}

export function blockRows(block: Block, paint: Paint, width: number, indent = "", hintInColumn = false) {
	const inner = Math.max(1, width - visibleWidth(indent));
	const rows = block.style(block.lines).flatMap((line) => wrapRows(line, inner).map((row) => `${indent}${row}`));

	if (paint.expanded || rows.length <= PREVIEW_LINES) return rows;
	const hidden = rows.length - PREVIEW_LINES;
	const noun = block.keep === "end" ? "earlier lines" : "more lines";
	const marker = hintInColumn ? `${indent}${hintRow(paint, hidden, noun, inner)}` : hintRow(paint, hidden, noun, width);

	return block.keep === "end" ? [marker, ...rows.slice(-PREVIEW_LINES)] : [...rows.slice(0, PREVIEW_LINES), marker];
}
