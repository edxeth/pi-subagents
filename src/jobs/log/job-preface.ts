import {
	documentItems,
	itemPosition,
	scanItems,
	type SearchLimits,
	startSearchClock,
	stopSearchClock,
} from "../../observe/history/pattern-search.ts";
import type { SearchPattern } from "../../observe/history/search-pattern.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { CUT, fitChars, type PageRow, plainRow, rowBytes, rowsBytes } from "./job-log-pages.ts";

export interface PrefacePosition {
	row: number;
	char: number;
}

interface PrefaceRows {
	rows: PageRow[];
	used: number;
	next?: PrefacePosition;
}

const CUT_BYTES = Buffer.byteLength(CUT);

const ROW_OVERHEAD = rowBytes({ kind: "line", number: 0, text: "" }, 0);

const CONTEXT_LINE_CHARS = 400;

const MATCH_WINDOW_CHARS = 150;

const MAX_HITS = 200;

function charEnd(text: string, at: number) {
	const code = text.charCodeAt(at);

	return code >= 0xd800 && code <= 0xdbff && at + 1 < text.length ? at + 2 : at + 1;
}

export function prefaceRows(texts: string[], from: PrefacePosition, room: number, width: number) {
	const page: PrefaceRows = { rows: [], used: 0 };

	for (let row = from.row, char = from.char; row < texts.length; row++, char = 0) {
		const text = texts[row];
		const head = char > 0 ? CUT : "";
		const whole: PageRow = { kind: "line", number: row + 1, text: `${head}${escapeControl(text.slice(char))}` };

		if (page.used + rowBytes(whole, width) <= room) {
			page.rows.push(whole);
			page.used += rowBytes(whole, width);
			continue;
		}

		if (page.rows.length > 0) {
			page.next = { row, char };
			break;
		}

		const avail = room - width - ROW_OVERHEAD - Buffer.byteLength(head) - CUT_BYTES;
		// WARNING: take at least one character, or a page too small for one never moves on.
		const to = Math.max(fitChars(text, char, avail), charEnd(text, char));

		const part: PageRow = {
			kind: "line",
			number: row + 1,
			text: `${head}${escapeControl(text.slice(char, to))}${CUT}`,
		};

		page.rows.push(part);
		page.used += rowBytes(part, width);
		page.next = to < text.length ? { row, char: to } : row + 1 < texts.length ? { row: row + 1, char: 0 } : undefined;
		break;
	}

	return page;
}

function clipped(text: string) {
	const shown = text.slice(0, CONTEXT_LINE_CHARS);

	return `${escapeControl(shown)}${shown.length < text.length ? CUT : ""}`;
}

function excerpt(text: string, hit: { char: number; length: number }) {
	if (text.length <= CONTEXT_LINE_CHARS) return escapeControl(text);
	let first = Math.max(0, hit.char - MATCH_WINDOW_CHARS);

	if ((text.charCodeAt(first) & 0xfc00) === 0xdc00) first++;
	const last = Math.min(text.length, hit.char + Math.max(1, hit.length) + MATCH_WINDOW_CHARS);

	return `${first > 0 ? CUT : ""}${escapeControl(text.slice(first, last))}${last < text.length ? CUT : ""}`;
}

export interface CommandSearch {
	texts: string[];
	firstLine: number;
	lines: number;
	pattern: SearchPattern;
	context: number;
}

interface CommandHits {
	rows: PageRow[];
	used: number;
	hits: number;
	notes: string[];
	next?: PrefacePosition;
}

async function commandHits(search: CommandSearch, from: number, limits: SearchLimits) {
	const lines = search.texts.slice(search.firstLine, search.firstLine + search.lines);
	const start = Math.max(0, from - search.firstLine);
	const items = [...documentItems(lines, { line: start, char: 0 })];
	const clock = startSearchClock(limits);

	const scan = await scanItems(
		search.pattern,
		{ items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: MAX_HITS },
		clock,
	);

	stopSearchClock(clock);
	const hits = new Map<number, { char: number; length: number }>();

	for (const hit of scan.hits) {
		const at = itemPosition(items[hit.item], hit.index);
		const row = at.line + search.firstLine;

		if (!hits.has(row)) hits.set(row, { char: at.char, length: hit.length });
	}

	const whole = scan.skipped.length === 0 && scan.reached.item >= items.length;

	return { hits, whole };
}

export async function searchCommand(
	search: CommandSearch,
	from: number,
	page: { room: number; width: number },
	limits: SearchLimits,
) {
	const found = await commandHits(search, from, limits);
	const result: CommandHits = { rows: [], used: 0, hits: found.hits.size, notes: [] };
	let shownThrough = from - 1;

	if (!found.whole) result.notes.push("the pattern took too long on the command: matches in it may be missing");

	for (const [row, hit] of found.hits) {
		if (row <= shownThrough) continue;
		const first = Math.max(shownThrough + 1, row - search.context);
		const last = Math.min(search.texts.length - 1, row + search.context);
		let block: PageRow[] = first > shownThrough + 1 && result.rows.length > 0 ? [plainRow("--")] : [];

		for (let context = first; context <= last; context++) {
			const text = context === row ? excerpt(search.texts[row], hit) : clipped(search.texts[context]);
			block.push({ kind: "line", number: context + 1, text });
		}

		if (result.used + rowsBytes(block, page.width) > page.room) {
			if (result.rows.length > 0) {
				result.next = { row, char: 0 };
				break;
			}

			const text = excerpt(search.texts[row], hit);
			const room = page.room - page.width - ROW_OVERHEAD - CUT_BYTES;
			const to = Math.max(fitChars(text, 0, room), charEnd(text, 0));
			block = [{ kind: "line", number: row + 1, text: `${text.slice(0, to)}${to < text.length ? CUT : ""}` }];
		}

		result.rows.push(...block);
		result.used += rowsBytes(block, page.width);
		shownThrough = Math.max(row, last);
	}

	return result;
}
