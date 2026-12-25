import type { KeybindingHints, Theme } from "@earendil-works/pi-coding-agent";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { hint, type Paint, PREVIEW_LINES } from "../../observe/subagent-status-paint.ts";

const ESC = String.fromCharCode(27);

const EXPAND_KEY = "app.tools.expand";

const STYLE = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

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

export function hangingRows(text: string, width: number, hang: number) {
	const pad = " ".repeat(Math.min(hang, Math.max(0, width - 1)));
	const [first = "", ...rest] = wrapRows(text, Math.max(1, width - pad.length));

	return [first, ...rest.map((row) => `${pad}${row}`)];
}

export function hintRow(paint: Paint, hidden: number, noun: string, width: number) {
	const full = hint(paint, hidden, noun);

	if (visibleWidth(full) <= width) return full;
	const short = noun.split(" ")[0] ?? noun;

	const key = paint.keyHint(EXPAND_KEY, "").trimEnd();
	const compact = `${paint.theme.fg("muted", `… ${hidden} ${short} ·`)} ${key}`;

	if (visibleWidth(compact) <= width) return compact;

	return fitRow(`${paint.theme.fg("muted", `… ${hidden} ·`)} ${key}`, width);
}

export interface Hiding {
	hidden: boolean;
	counted: boolean;
}

function readable(rows: string[]) {
	return rows
		.flatMap((row) => {
			const text = row.replace(STYLE, "").trimEnd();

			return text.trim() === "" ? [] : [text];
		})
		.join("\n");
}

export function hidingOf(draw: (expanded: boolean, keyHint: Paint["keyHint"]) => string[], keyHint: Paint["keyHint"]) {
	let counted = false;

	const collapsed = draw(false, (binding, words) => {
		counted = true;

		return keyHint(binding, words);
	});

	return { hidden: counted || readable(collapsed) !== readable(draw(true, keyHint)), counted } satisfies Hiding;
}

// WARNING: README (exec_command): one hint per view: a counted "… more lines" row already names the key.
export function needsExpandHint(...parts: Hiding[]) {
	return parts.some((part) => part.hidden) && !parts.some((part) => part.counted);
}

export function expandHintText(keyText: KeybindingHints["keyText"]) {
	const key = keyText(EXPAND_KEY);

	return key === "" ? "" : ` (${key} to expand)`;
}

export function titleRows(row: string, hintText: string, theme: Theme, width: number, indent = "") {
	if (hintText === "") return [fitRow(row, width)];

	if (visibleWidth(row) + visibleWidth(hintText) <= width) return [`${row}${theme.fg("dim", hintText)}`];

	return [fitRow(row, width), fitRow(`${indent}${theme.fg("dim", hintText.trimStart())}`, width)];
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
