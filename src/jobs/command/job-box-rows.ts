import type { AgentToolResult } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { homedir } from "node:os";
import { formatBinaryBytes, LOG_TAIL_BYTES } from "../log/background-job-log.ts";
import { jobLogDisplayPath } from "../log/job-log-folders.ts";
import { terminalLogLine } from "../log/terminal-log-text.ts";
import type { DisplayWarning } from "./background-command-display.ts";
import { type Block, blockRows, hangingRows, wrapRows } from "./background-preview.ts";
import { resultText } from "./pi-bash-result.ts";
import { cutToCells as fitRow } from "../../text/cell-fit.ts";
import { codeLines, type Paint, plainCode } from "../../text/preview-rows.ts";
import { inlineText } from "../../text/plain-text.ts";

const LOG_LABEL = "Log: ";

const NO_COMPLETE_LINE = `no complete line in its last ${formatBinaryBytes(LOG_TAIL_BYTES)}`;

export function codeBlock(command: string, paint: Paint) {
	return {
		lines: plainCode(command),
		keep: "start" as const,
		style: (lines: string[]) => (lines.length === 0 ? [] : codeLines(lines.join("\n"), "bash", paint)),
	};
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

function chunked(text: string, width: number, hang: number) {
	const pad = " ".repeat(Math.min(hang, Math.max(0, width - 1)));
	const rows: string[] = [];
	let row = "";

	for (const { segment } of graphemes.segment(text)) {
		const room = rows.length === 0 ? width : width - pad.length;

		if (row !== "" && visibleWidth(row + segment) > room) {
			rows.push(row);
			row = "";
		}

		row += segment;
	}

	rows.push(row);

	return rows.map((part, index) => (index === 0 ? part : `${pad}${part}`));
}

export function logPathLines(logPath: string, more: boolean, paint: Paint, width: number) {
	if (!paint.expanded) return [];
	const { theme } = paint;
	const parts = chunked(`${LOG_LABEL}${inlineText(tildePath(jobLogDisplayPath(logPath)))}`, width, LOG_LABEL.length);
	const rows = parts.map((part) => theme.fg("dim", part));
	const last = parts.at(-1) ?? "";
	const remark = " · has earlier lines";

	if (more && visibleWidth(`${last}${remark}`) <= width) rows[rows.length - 1] = theme.fg("dim", `${last}${remark}`);
	else if (more) rows.push(theme.fg("dim", `${" ".repeat(Math.min(LOG_LABEL.length, width - 1))}has earlier lines`));

	return ["", ...rows.map((row) => fitRow(row, width))];
}

function tildePath(path: string) {
	const home = homedir();

	return home !== "" && (path === home || path.startsWith(`${home}/`)) ? `~${path.slice(home.length)}` : path;
}

export function warningRows(warnings: DisplayWarning[], paint: Paint, width: number, indent = "") {
	const { theme } = paint;
	const inner = Math.max(1, width - visibleWidth(indent));
	const mark = `${theme.fg("warning", "!")} `;

	return warnings.flatMap((warning) => {
		const text = `${mark}${theme.fg("warning", inlineText(warning.text))}`;

		if (!paint.expanded) return [`${indent}${fitRow(text, inner)}`];
		const detail = warning.detail === undefined ? "" : theme.fg("muted", ` · ${inlineText(warning.detail)}`);

		return hangingRows(`${text}${detail}`, inner, 2).map((row) => `${indent}${row}`);
	});
}

export function noteRows(notes: string[], paint: Paint, width: number, indent = "") {
	const inner = Math.max(1, width - visibleWidth(indent));

	return notes.map((note) => `${indent}${fitRow(paint.theme.fg("dim", inlineText(note)), inner)}`);
}

function outputBlock(lines: string[], { theme }: Paint) {
	return {
		lines: lines.map(terminalLogLine),
		keep: "end",
		style: (shown) => shown.map((line) => theme.fg("toolOutput", line)),
	} satisfies Block;
}

export function tailLines(text: string, count: number) {
	return count <= 0 ? [] : text.split("\n").slice(-count);
}

export function logRows(
	log: { lines: string[]; more: boolean; empty: string | undefined },
	paint: Paint,
	width: number,
	indent = "",
) {
	const { theme } = paint;

	if (log.lines.length > 0) return blockRows(outputBlock(log.lines, paint), paint, width, indent, true);

	const inner = Math.max(1, width - visibleWidth(indent));

	if (log.more) return wrapRows(theme.fg("muted", NO_COMPLETE_LINE), inner).map((row) => `${indent}${row}`);

	return log.empty === undefined ? [] : [`${indent}${fitRow(theme.fg("muted", log.empty), inner)}`];
}

export function contentText(content: AgentToolResult<unknown>["content"] | string) {
	return Array.isArray(content) ? resultText({ content }) : content;
}

export function fallbackRows(message: string, paint: Paint, width: number) {
	return blockRows(outputBlock(message.split("\n"), paint), paint, width);
}
