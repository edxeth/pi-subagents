import {
	MAY_MISS_NOTE,
	mayReachBeyondContext,
	scanItems,
	type SearchItem,
	type SearchLimits,
	SLOW_SEARCH_MS,
	startSearchClock,
	stopSearchClock,
} from "../../observe/history/pattern-search.ts";
import type { SearchPattern } from "../../observe/history/search-pattern.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { type OpenJobLog, readLogBytes } from "./job-log-file.ts";
import {
	CUT,
	fitChars,
	type LogPosition,
	logCursor,
	numberWidth,
	type PageRow,
	plainRow,
	rowBytes,
	rowsBytes,
} from "./job-log-pages.ts";
import {
	charStartAtOrAfter,
	charStartAtOrBefore,
	countNewlines,
	type DecodedBytes,
	decodeBytes,
	NEWLINE,
	unfinishedTail,
} from "./job-log-text.ts";

const CHUNK_BYTES = 8192;

const CONTEXT_BYTES = 1024;

const BATCH_PIECES = 8;

const MAX_HITS = 200;

const CONTEXT_LINE_CHARS = 400;

const LINE_PROBE_BYTES = CONTEXT_LINE_CHARS * 4 + 1;

const MATCH_WINDOW_CHARS = 150;

const MATCH_WINDOW_BYTES = MATCH_WINDOW_CHARS * 4;

interface KnownPosition extends LogPosition {
	line: number;
}

interface Piece {
	item: SearchItem;
	base: number;
	raw: Buffer;
	decoded: DecodedBytes;
	start: KnownPosition;
	end: KnownPosition;
}

interface LogHit {
	offset: number;
	end: number;
	line: number;
}

interface LogScan {
	hits: LogHit[];
	skipped: KnownPosition[];
	reached?: KnownPosition;
	partial: boolean;
	ms: number;
}

function logPiece(log: OpenJobLog, start: KnownPosition) {
	const from = Math.max(0, start.offset - CONTEXT_BYTES);
	let end = Math.min(log.size, start.offset + CHUNK_BYTES);
	const to = Math.min(log.size, end + CONTEXT_BYTES);
	const read = readLogBytes(log, from, to - from);

	if (end < log.size) {
		const newline = read.lastIndexOf(NEWLINE, end - from - 1);

		end =
			newline >= start.offset - from
				? from + newline + 1
				: Math.max(start.offset + 1, from + charStartAtOrBefore(read, end - from));
	}

	const low = from > 0 ? Math.min(charStartAtOrAfter(read, 0), start.offset - from) : 0;
	const high = from + read.length < log.size ? read.length - unfinishedTail(read) : read.length;
	const raw = read.subarray(low, Math.max(high, end - from));
	const base = from + low;
	const decoded = decodeBytes(raw);
	const last = raw[end - base - 1];

	return {
		item: {
			text: decoded.text,
			from: decoded.indexAt(start.offset - base),
			until: decoded.indexAt(end - base),
			openEnd: base + raw.length < log.size,
			origin: { line: 0, char: 0, lineStarts: [0], partial: base > 0 || base + raw.length < log.size },
		},
		base,
		raw,
		decoded,
		start,
		end: {
			offset: end,
			line: start.line + countNewlines(raw, start.offset - base, end - base),
			mid: end > start.offset ? last !== NEWLINE : start.mid,
		},
	} satisfies Piece;
}

function positionIn(piece: Piece, index: number) {
	const offset = piece.base + piece.decoded.byteAt(index);
	const relative = offset - piece.base;
	const before = piece.raw[relative - 1];

	return {
		offset,
		line: piece.start.line + countNewlines(piece.raw, piece.start.offset - piece.base, relative),
		mid: offset === piece.start.offset ? piece.start.mid : before !== undefined && before !== NEWLINE,
	} satisfies KnownPosition;
}

function hitIn(piece: Piece, index: number, length: number) {
	const at = positionIn(piece, index);

	return {
		offset: at.offset,
		end: piece.base + piece.decoded.byteAt(Math.min(piece.decoded.text.length, index + Math.max(1, length))),
		line: at.line,
	} satisfies LogHit;
}

async function scanLog(log: OpenJobLog, pattern: SearchPattern, start: KnownPosition, limits: SearchLimits) {
	const clock = startSearchClock(limits);
	const found: LogScan = { hits: [], skipped: [], partial: false, ms: 0 };
	let at = start;

	while (at.offset < log.size && found.hits.length < MAX_HITS) {
		const pieces: Piece[] = [];

		for (let next = at; pieces.length < BATCH_PIECES && next.offset < log.size; next = pieces[pieces.length - 1].end) {
			pieces.push(logPiece(log, next));
		}

		for (const piece of pieces) found.partial ||= piece.item.origin.partial;
		const items = pieces.map((piece) => piece.item);

		// oxlint-disable-next-line no-await-in-loop -- one batch after the other, each within the call's search time
		const scan = await scanItems(
			pattern,
			{ items, groups: items.map((_, item) => item), firstPerGroup: false, maxHits: MAX_HITS - found.hits.length },
			clock,
		);

		for (const hit of scan.hits) found.hits.push(hitIn(pieces[hit.item], hit.index, hit.length));

		for (const piece of scan.skipped) found.skipped.push(positionIn(pieces[piece.item], piece.at));
		const stopped = pieces[scan.reached.item];

		if (stopped) {
			found.reached = positionIn(stopped, Math.max(scan.reached.at, stopped.item.from));
			break;
		}

		at = pieces[pieces.length - 1].end;
	}

	if (!found.reached && at.offset < log.size) found.reached = at;
	found.ms = stopSearchClock(clock);

	return found;
}

const LINE_SEEK_BYTES = 256 * 1024;

const SEEK_CHUNK_BYTES = 8192;

function lineStartBefore(log: OpenJobLog, end: number) {
	for (let to = end; to > 0;) {
		if (end - to >= LINE_SEEK_BYTES) return undefined;
		const from = Math.max(0, to - SEEK_CHUNK_BYTES);
		const newline = readLogBytes(log, from, to - from).lastIndexOf(NEWLINE);

		if (newline !== -1) return from + newline + 1;
		to = from;
	}

	return 0;
}

function lineEndFrom(log: OpenJobLog, at: number) {
	for (let from = at; from - at < LINE_SEEK_BYTES; from += SEEK_CHUNK_BYTES) {
		if (from >= log.size) return log.size;
		const newline = readLogBytes(log, from, SEEK_CHUNK_BYTES).indexOf(NEWLINE);

		if (newline !== -1) return from + newline;
	}

	return undefined;
}

function lineRow(log: OpenJobLog, line: number, from: number, to: number | undefined) {
	const read = readLogBytes(log, from, Math.min(to ?? Infinity, from + LINE_PROBE_BYTES) - from);
	const lineCut = to === undefined || read.length < to - from;
	const text = decodeBytes(read.subarray(0, read.length - (lineCut ? unfinishedTail(read) : 0))).text;
	const shown = text.slice(0, CONTEXT_LINE_CHARS);
	const cut = shown.length < text.length || lineCut;

	return { kind: "line", number: line + 1, text: `${escapeControl(shown)}${cut ? CUT : ""}` } satisfies PageRow;
}

function lineEndRow(log: OpenJobLog, line: number, to: number) {
	const from = Math.max(0, to - LINE_PROBE_BYTES);
	const read = readLogBytes(log, from, to - from);
	const text = decodeBytes(read.subarray(charStartAtOrAfter(read, 0))).text;
	let first = Math.max(0, text.length - CONTEXT_LINE_CHARS);

	if ((text.charCodeAt(first) & 0xfc00) === 0xdc00) first++;

	return { kind: "line", number: line + 1, text: `${CUT}${escapeControl(text.slice(first))}` } satisfies PageRow;
}

function farNote(count: number, side: "before" | "after", line: number) {
	const lines = count === 1 ? "1 line" : `${count} lines`;

	return plainRow(
		`(${lines} ${side} line ${line + 1} ${count === 1 ? "is" : "are"} not shown: line ${line + 1} is longer than the search reads, 256 KB)`,
	);
}

interface LineBounds {
	start: number | undefined;
	end: number | undefined;
}

function rowsBefore(log: OpenJobLog, line: number, start: number | undefined, count: number) {
	const rows: PageRow[] = [];
	let at = start;

	for (let back = 1; back <= count; back++) {
		if (at === undefined) {
			rows.unshift(farNote(count - back + 1, "before", line - back + 1));
			break;
		}

		if (at === 0) break;
		const end = at - 1;
		const from = lineStartBefore(log, end);
		rows.unshift(from === undefined ? lineEndRow(log, line - back, end) : lineRow(log, line - back, from, end));
		at = from;
	}

	return rows;
}

function rowsAfter(log: OpenJobLog, line: number, end: number | undefined, count: number) {
	const rows: PageRow[] = [];
	let at = end;

	for (let ahead = 1; ahead <= count; ahead++) {
		if (at === undefined) {
			rows.push(farNote(count - ahead + 1, "after", line + ahead - 1));
			break;
		}

		if (at + 1 >= log.size) break;
		const to = lineEndFrom(log, at + 1);
		rows.push(lineRow(log, line + ahead, at + 1, to));
		at = to;
	}

	return { rows, through: at };
}

interface HitWindow {
	from: number;
	raw: Buffer;
	start: number | undefined;
	end: number | undefined;
	rel: number;
}

function hitWindow(log: OpenJobLog, hit: LogHit) {
	const from = Math.max(0, hit.offset - LINE_PROBE_BYTES);
	const raw = readLogBytes(log, from, hit.end + LINE_PROBE_BYTES - from);
	const rel = hit.offset - from;
	const before = rel === 0 ? -1 : raw.lastIndexOf(NEWLINE, rel - 1);
	const after = raw.indexOf(NEWLINE, rel);
	const start = before !== -1 ? before + 1 : from === 0 ? 0 : undefined;
	const end = after !== -1 ? after : from + raw.length >= log.size ? raw.length : undefined;

	return { from, raw, start, end, rel } satisfies HitWindow;
}

function lineBounds(log: OpenJobLog, window: HitWindow, hit: LogHit) {
	return {
		start: window.start === undefined ? lineStartBefore(log, hit.offset) : window.from + window.start,
		end: window.end === undefined ? lineEndFrom(log, hit.offset) : window.from + window.end,
	} satisfies LineBounds;
}

function isShortLine(window: HitWindow) {
	if (window.start === undefined || window.end === undefined) return false;

	if (window.end - window.start >= LINE_PROBE_BYTES) return false;

	return decodeBytes(window.raw.subarray(window.start, window.end)).text.length <= CONTEXT_LINE_CHARS;
}

function matchRow(job: string, log: OpenJobLog, window: HitWindow, hit: LogHit, budget: number, width: number) {
	const regionFrom = charStartAtOrAfter(window.raw, Math.max(window.start ?? 0, window.rel - MATCH_WINDOW_BYTES));
	const hitEnd = hit.end - window.from;
	const regionTo = Math.min(window.end ?? window.raw.length, hitEnd + MATCH_WINDOW_BYTES);
	const lineGoesOn = regionTo < (window.end ?? Infinity);
	const unfinished = lineGoesOn ? unfinishedTail(window.raw.subarray(regionFrom, regionTo)) : 0;
	const region = window.raw.subarray(regionFrom, regionTo - unfinished);
	const decoded = decodeBytes(region);
	const hitIndex = decoded.indexAt(window.rel - regionFrom);
	let first = Math.max(0, hitIndex - MATCH_WINDOW_CHARS);

	if (first > 0 && first < decoded.text.length && (decoded.text.charCodeAt(first) & 0xfc00) === 0xdc00) first++;
	const offset = window.from + regionFrom + decoded.byteAt(first);
	const mid = window.start === undefined || offset > window.from + window.start;
	const cursor = `  [cursor "${logCursor(job, log, { offset, line: hit.line, mid })}" reads on from here]`;
	const wanted = Math.min(decoded.text.length, decoded.indexAt(hitEnd - regionFrom) + MATCH_WINDOW_CHARS);
	const room = budget - rowBytes({ kind: "line", number: hit.line, text: `${CUT}${CUT}${cursor}` }, width);
	const last = Math.min(wanted, fitChars(decoded.text, first, room));
	const lineEnd = window.end === undefined ? Infinity : window.from + window.end;
	const cutEnd = window.from + regionFrom + decoded.byteAt(last) < lineEnd;
	const text = `${mid ? CUT : ""}${escapeControl(decoded.text.slice(first, last))}${cutEnd ? CUT : ""}${cursor}`;

	return { kind: "line", number: hit.line + 1, text } satisfies PageRow;
}

export interface SearchRequest {
	job: string;
	pattern: SearchPattern;
	context: number;
	earlierHits: number;
}

interface SearchRows {
	rows: PageRow[];
	notes: string[];
	next?: LogPosition;
}

function afterHit(log: OpenJobLog, hit: LogHit) {
	const raw = readLogBytes(log, hit.offset, hit.end - hit.offset);

	return {
		offset: hit.end,
		line: hit.line + countNewlines(raw, 0, raw.length),
		mid: raw[raw.length - 1] !== NEWLINE,
	} satisfies KnownPosition;
}

export async function searchLogRows(
	log: OpenJobLog,
	request: SearchRequest,
	start: KnownPosition,
	budget: number,
	limits: SearchLimits,
) {
	const scan = await scanLog(log, request.pattern, start, limits);
	const width = numberWidth(start.line, log.size - start.offset);
	const page: SearchRows = { rows: [], notes: [] };
	let used = 0;
	let shownThrough = start.mid ? start.line : start.line - 1;
	let resume: KnownPosition | undefined;
	let rendered = 0;

	for (const [index, hit] of scan.hits.entries()) {
		const window = hitWindow(log, hit);
		const short = isShortLine(window);

		if (short && hit.line <= shownThrough) {
			rendered++;
			continue;
		}

		const bounds = lineBounds(log, window, hit);

		const before =
			hit.line - 1 <= shownThrough
				? []
				: rowsBefore(log, hit.line, bounds.start, request.context).filter(
						(row) => row.kind === "plain" || (row.number ?? 0) - 1 > shownThrough,
					);

		let block: PageRow[];
		let after: KnownPosition;
		let through: number;

		if (short) {
			const following = rowsAfter(log, hit.line, bounds.end, request.context);
			const match = lineRow(log, hit.line, bounds.start ?? 0, bounds.end);
			block = [...before, match, ...following.rows];
			through = hit.line + following.rows.filter((row) => row.kind === "line").length;
			after =
				following.through === undefined
					? { offset: (bounds.end ?? hit.end) + 1, line: hit.line + 1, mid: false }
					: { offset: following.through + 1, line: through + 1, mid: false };
		} else {
			const lastOnLine = scan.hits[index + 1]?.line !== hit.line;
			const following = lastOnLine ? rowsAfter(log, hit.line, bounds.end, request.context).rows : [];
			const room = budget - used - rowsBytes([...before, ...following], width);
			block = [...before, matchRow(request.job, log, window, hit, room, width), ...following];
			after = afterHit(log, hit);
			through = following.length > 0 ? hit.line + following.filter((row) => row.kind === "line").length : hit.line - 1;
		}

		if (used + rowsBytes(block, width) > budget && rendered === 0) {
			block = [matchRow(request.job, log, window, hit, budget - used, width)];
			after = afterHit(log, hit);
			through = hit.line - 1;
		}

		const first = block.find((row) => row.kind === "line");
		const gap = first?.kind === "line" && (first.number ?? 0) - 1 > shownThrough + 1;

		if (gap && page.rows.length > 0) block.unshift(plainRow("--"));

		if (used + rowsBytes(block, width) > budget && rendered > 0) break;

		for (const row of block) page.rows.push(row);
		used += rowsBytes(block, width);
		rendered++;
		resume = after;
		shownThrough = Math.max(shownThrough, through);
	}

	let next: KnownPosition | undefined;

	if (rendered < scan.hits.length) next = resume;
	else if (scan.reached) next = resume && resume.offset >= scan.reached.offset ? resume : scan.reached;

	if (next && next.offset < log.size) page.next = next;

	for (const piece of scan.skipped) {
		page.notes.push(`the pattern took over 50 ms at line ${piece.line + 1}; the rest of that 8 KB piece was skipped`);
	}

	const mayMiss = scan.partial && mayReachBeyondContext(request.pattern);

	if (mayMiss) page.notes.push(MAY_MISS_NOTE);

	if (scan.ms > SLOW_SEARCH_MS)
		page.notes.push("the search took over 1 s: matches may be missing (this runtime may not stop a slow pattern)");

	if (scan.hits.length === 0 && request.earlierHits === 0) {
		if (page.next) page.rows.push(plainRow("no line matches so far"));
		else
			page.rows.push(
				plainRow(mayMiss ? "no line matches in the searched pieces; a match may have been missed" : "no line matches"),
			);
	}

	return page;
}
