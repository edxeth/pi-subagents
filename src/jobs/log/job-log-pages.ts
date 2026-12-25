import { formatSize } from "../../observe/history/child-history-entries.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { encodeCursor } from "../../text/history-cursor.ts";
import { logIdentity, type OpenJobLog, readLogBytes } from "./job-log-file.ts";
import { charStartAtOrAfter, decodeBytes, NEWLINE, unfinishedTail } from "./job-log-text.ts";

export interface LogPosition {
	offset: number;
	line: number | undefined;
	mid: boolean;
}

export interface KnownPosition extends LogPosition {
	line: number;
}

export type PageRow = { kind: "line"; number: number | undefined; text: string } | { kind: "plain"; text: string };

export const CUT = "…";

export const CUT_BYTES = Buffer.byteLength(CUT);

export const ROW_OVERHEAD = Buffer.byteLength("│ ") + 1;

export const MAX_HITS = 200;

export const CONTEXT_LINE_CHARS = 400;

export const MATCH_WINDOW_CHARS = 150;

const OPEN_DEFAULT_BYTES = 4096;

const CUT_LINE_BYTES = 200;

export function numberWidth(line: number | undefined, budget: number) {
	return String((line ?? 0) + 1 + Math.max(0, budget)).length;
}

export function rowBytes(row: PageRow, width: number) {
	return Buffer.byteLength(row.text) + (row.kind === "line" ? width + ROW_OVERHEAD : 1);
}

export function rowsBytes(rows: PageRow[], width: number) {
	let total = 0;

	for (const row of rows) total += rowBytes(row, width);

	return total;
}

export function plainRow(text: string) {
	return { kind: "plain", text } satisfies PageRow;
}

export function formatRows(rows: PageRow[]) {
	let widest = 1;

	for (const row of rows) if (row.kind === "line" && row.number !== undefined) widest = Math.max(widest, row.number);
	const width = String(widest).length;

	return rows.map((row) =>
		row.kind === "plain"
			? row.text
			: `${row.number === undefined ? " ".repeat(width) : String(row.number).padStart(width)}│ ${row.text}`,
	);
}

export function contextText(text: string, goesOn = false) {
	const shown = text.slice(0, CONTEXT_LINE_CHARS);

	return `${escapeControl(shown)}${goesOn || shown.length < text.length ? CUT : ""}`;
}

function escapedBytes(text: string) {
	return Buffer.byteLength(escapeControl(text));
}

export function fitChars(text: string, from: number, avail: number) {
	let low = from;
	let high = Math.min(text.length, from + Math.max(0, avail));

	while (low < high) {
		const middle = Math.ceil((low + high) / 2);

		if (escapedBytes(text.slice(from, middle)) <= avail) low = middle;
		else high = middle - 1;
	}

	const code = text.charCodeAt(low - 1);

	return low < text.length && low > from && code >= 0xd800 && code <= 0xdbff ? low - 1 : low;
}

export function logCursor(entry: string, log: OpenJobLog, position: LogPosition) {
	return encodeCursor({
		entry,
		line: position.line ?? 0,
		char: 0,
		log: { offset: position.offset, mid: position.mid, identity: logIdentity(log, position.offset), size: log.size },
	});
}

interface RenderedLog {
	rows: PageRow[];
	next?: LogPosition;
}

export function renderLog(
	log: OpenJobLog,
	start: LogPosition,
	budget: number,
	width = numberWidth(start.line, budget),
) {
	const rendered: RenderedLog = { rows: [] };
	const raw = readLogBytes(log, start.offset, budget);
	const windowEnd = start.offset + raw.length;
	let used = 0;
	// WARNING: a handed-on position is a character boundary of its decoding; skipping stray continuation bytes loses them.
	let at = 0;
	let line = start.line;
	let mid = start.mid;

	while (at < raw.length) {
		const newline = raw.indexOf(NEWLINE, at);
		const cutByWindow = newline === -1 && windowEnd < log.size;
		let end = newline === -1 ? raw.length : newline;

		if (cutByWindow) end -= unfinishedTail(raw.subarray(at, end));
		const decoded = decodeBytes(raw.subarray(at, end));
		const head = mid ? CUT : "";
		const avail = budget - used - width - ROW_OVERHEAD - Buffer.byteLength(head) - CUT_BYTES;

		if (avail < 0) break;
		const to = fitChars(decoded.text, 0, avail);
		const whole = to === decoded.text.length && !cutByWindow;

		if (!whole && rendered.rows.length > 0) break;

		const row: PageRow = {
			kind: "line",
			number: line === undefined ? undefined : line + 1,
			text: `${head}${escapeControl(decoded.text.slice(0, to))}${whole ? "" : CUT}`,
		};

		rendered.rows.push(row);
		used += rowBytes(row, width);

		if (!whole) {
			at += decoded.byteAt(to);
			mid = true;
			break;
		}

		at = end + 1;
		line = line === undefined ? undefined : line + 1;
		mid = false;
	}

	const offset = start.offset + at;

	if (offset < log.size) rendered.next = { offset, line, mid };

	return rendered;
}

function tailStart(log: OpenJobLog, part: number, width: number) {
	const from = Math.max(0, log.size - part);
	const raw = readLogBytes(log, from, log.size - from);
	let end = raw[raw.length - 1] === NEWLINE ? raw.length - 1 : raw.length;
	let used = 0;

	while (end >= 0) {
		const newline = end === 0 ? -1 : raw.lastIndexOf(NEWLINE, end - 1);
		const cost = escapedBytes(decodeBytes(raw.subarray(newline + 1, end)).text) + width + ROW_OVERHEAD;

		if ((newline === -1 && from > 0) || used + cost > part) {
			if (used > 0) return { offset: from + end + 1, line: undefined, mid: false } satisfies LogPosition;
			break;
		}

		used += cost;

		if (newline === -1) return { offset: 0, line: undefined, mid: false } satisfies LogPosition;
		end = newline;
	}

	const room = Math.max(1, part - width - ROW_OVERHEAD - CUT_BYTES);
	const cut = Math.max(0, raw.length - room);

	return { offset: from + charStartAtOrAfter(raw, cut), line: undefined, mid: from + cut > 0 } satisfies LogPosition;
}

function where(position: LogPosition) {
	const line = position.line === undefined ? "" : `line ${position.line + 1}`;

	return position.mid ? `${line} (byte ${position.offset})` : line;
}

export function defaultLogRows(log: OpenJobLog, first: LogPosition, room: number) {
	const whole = Math.max(0, Math.min(OPEN_DEFAULT_BYTES, room - CUT_LINE_BYTES));
	const width = numberWidth(first.line, whole);
	const all = renderLog(log, first, whole, width);

	if (!all.next) return all;
	const part = Math.floor(whole / 2);
	const head = renderLog(log, first, part, width);
	const tail = tailStart(log, part, width);

	if (!head.next || tail.offset <= head.next.offset) return all;
	const shown = renderLog(log, tail, part * 2, width);

	const cut = plainRow(
		`${CUT} cut: ${where(head.next)} to the last ${formatSize(log.size - tail.offset)} of the log; the cursor below reads on from the cut`,
	);

	return { rows: [...head.rows, cut, ...shown.rows], next: head.next } satisfies RenderedLog;
}
