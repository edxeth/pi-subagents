import {
	itemPosition,
	MAY_MISS_NOTE,
	mayReachBeyondContext,
	resumePosition,
	type ScanOutcome,
	scanItems,
	type SearchItem,
	type SearchLimits,
	SLOW_SEARCH_MS,
	startSearchClock,
	stopSearchClock,
} from "../session/pattern-search.ts";
import { type EntryDocument, searchItems } from "../session/entry-document.ts";
import type { SearchPattern } from "../session/search-pattern.ts";
import {
	availability,
	entrySummary,
	formatSize,
	type HistoryScope,
	isAbandoned,
	stepDocument,
} from "./child-history-entries.ts";
import { comparePositions, type DocPosition, headAndTail, renderFrom, renderSegment } from "./document-pages.ts";
import { type CursorPosition, encodeCursor } from "./history-cursor.ts";

const OPEN_DEFAULT_BYTES = 4096;

const CUT_LINE_BYTES = 200;

const SEARCH_BATCH_ITEMS = 32;

export const OPEN_PAGE_BYTES = 16 * 1024;

const MATCH_WINDOW_CHARS = 150;

const CONTEXT_LINE_CHARS = 400;

const MAX_HITS = 200;

export interface OpenRequest {
	number: string;
	cursor: CursorPosition | undefined;
	pattern: SearchPattern | undefined;
	context: number;
}

export interface PageCut {
	from: DocPosition;
	to?: DocPosition;
}

interface OpenPage {
	lines: string[];
	notes: string[];
	next?: string;
	cut?: PageCut;
}

type OpenResult = { kind: "error"; message: string } | { kind: "ok"; page: OpenPage };

function documentBytes(lines: string[]) {
	return lines.reduce((sum, line) => sum + Buffer.byteLength(line) + 1, 0);
}

function headerLine(scope: HistoryScope, number: string, lines: string[]) {
	const entry = scope.index.byNumber.get(number);

	if (!entry) return "";
	const abandoned = isAbandoned(scope, entry) ? " · abandoned: off the active branch" : "";

	return `${scope.label} entry ${number}: ${entrySummary(entry, scope.running)} · ${availability(entry, scope.running).join(", ")}${abandoned} · ${lines.length} lines, ${formatSize(documentBytes(lines))}`;
}

function cursorFor(number: string, position: DocPosition) {
	return encodeCursor({ entry: number, line: position.line, char: position.char });
}

function defaultPage(lines: string[], number: string, room: number) {
	const whole = Math.max(0, Math.min(OPEN_DEFAULT_BYTES, room - CUT_LINE_BYTES));
	const view = headAndTail(lines, whole, Math.floor(whole / 2));
	const page: OpenPage = { lines: [...view.head.lines], notes: [] };

	if (view.cutFrom) {
		page.next = cursorFor(number, view.cutFrom);
		page.cut = view.tail && view.cutTo ? { from: view.cutFrom, to: view.cutTo } : { from: view.cutFrom };
	}

	if (view.tail && view.cutFrom && view.cutTo) {
		const from = view.cutFrom.char > 0 ? ` (from char ${view.cutFrom.char})` : "";
		const to = view.cutTo.char > 0 ? ` (to char ${view.cutTo.char})` : "";
		page.lines.push(
			`… cut: line ${view.cutFrom.line + 1}${from} to line ${view.cutTo.line + 1}${to}; the cursor below reads on from the cut`,
		);
		page.lines.push(...view.tail.lines);
	}

	return page;
}

function readPage(lines: string[], number: string, start: DocPosition, budget: number) {
	const rendered = renderFrom(lines, start, budget);
	const page: OpenPage = { lines: rendered.lines, notes: [] };

	if (rendered.next) page.next = cursorFor(number, rendered.next);

	if (rendered.lines.length === 0 && !rendered.next) page.notes.push("end of the entry");

	return page;
}

function contextLine(lines: string[], line: number) {
	const text = lines[line];
	const to = Math.min(text.length, CONTEXT_LINE_CHARS);

	return renderSegment(lines, { line, from: 0, to });
}

interface FoundHit extends DocPosition {
	length: number;
}

interface DocumentScan {
	hits: FoundHit[];
	reached?: DocPosition;
	skipped: DocPosition[];
	partial: boolean;
	ms: number;
}

async function scanDocument(document: EntryDocument, pattern: SearchPattern, start: DocPosition, limits: SearchLimits) {
	const clock = startSearchClock(limits);
	const items = searchItems(document, start);
	const found: DocumentScan = { hits: [], skipped: [], partial: false, ms: 0 };

	for (;;) {
		const batch: SearchItem[] = [];

		for (let next = items.next(); !next.done; next = items.next()) {
			batch.push(next.value);
			found.partial ||= next.value.origin.partial;

			if (batch.length >= SEARCH_BATCH_ITEMS) break;
		}

		if (batch.length === 0) break;

		// oxlint-disable-next-line no-await-in-loop -- one batch after the other, each within the call's search time
		const scan: ScanOutcome = await scanItems(
			pattern,
			{
				items: batch,
				groups: batch.map((_, item) => item),
				firstPerGroup: false,
				maxHits: MAX_HITS - found.hits.length,
			},
			clock,
		);

		for (const hit of scan.hits) found.hits.push({ ...itemPosition(batch[hit.item], hit.index), length: hit.length });

		for (const piece of scan.skipped) found.skipped.push(itemPosition(batch[piece.item], piece.at));
		found.reached = resumePosition(batch, scan.reached);

		if (found.reached) break;
	}

	found.ms = stopSearchClock(clock);

	return found;
}

function hitWindow(lines: string[], number: string, hit: FoundHit, budget: number) {
	const line = lines[hit.line];
	const from = Math.max(0, hit.char - MATCH_WINDOW_CHARS);
	const cursor = `  [cursor "${cursorFor(number, { line: hit.line, char: from })}" reads on from here]`;
	const to = Math.min(line.length, hit.char + Math.max(1, hit.length) + MATCH_WINDOW_CHARS);
	const shown = renderFrom(lines, { line: hit.line, char: from }, Math.max(0, budget - Buffer.byteLength(cursor)));
	const segment = shown.segments[0];
	const end = segment === undefined ? from : Math.min(segment.to, to);

	return `${renderSegment(lines, { line: hit.line, from, to: end })}${cursor}`;
}

async function searchPage(
	lines: string[],
	document: EntryDocument,
	request: OpenRequest,
	pattern: SearchPattern,
	start: DocPosition,
	budget: number,
	limits: SearchLimits,
) {
	const scan = await scanDocument(document, pattern, start, limits);
	const page: OpenPage = { lines: [], notes: [] };
	let used = 0;
	let shownThrough = start.line - 1;
	let resume: DocPosition | undefined;
	let rendered = 0;

	const fits = (block: string[]) => used + documentBytes(block) <= budget;

	const emit = (block: string[]) => {
		page.lines.push(...block);
		used += documentBytes(block);
	};

	for (const hit of scan.hits) {
		const line = lines[hit.line];
		let block: string[];
		let after: DocPosition;

		if (line.length <= CONTEXT_LINE_CHARS) {
			if (hit.line <= shownThrough) {
				rendered++;
				continue;
			}

			const first = Math.max(shownThrough + 1, hit.line - request.context);
			const last = Math.min(lines.length - 1, hit.line + request.context);
			block = first > shownThrough + 1 && page.lines.length > 0 ? ["--"] : [];

			for (let at = first; at <= last; at++) block.push(contextLine(lines, at));
			after = { line: last + 1, char: 0 };

			if (!fits(block) && rendered === 0) {
				block = [hitWindow(lines, request.number, hit, budget)];
				after = { line: hit.line, char: hit.char + Math.max(1, hit.length) };
			}
		} else {
			block = [hitWindow(lines, request.number, hit, budget - used)];
			after = { line: hit.line, char: hit.char + Math.max(1, hit.length) };
		}

		if (!fits(block) && rendered > 0) break;
		emit(block);
		rendered++;
		resume = after;
		shownThrough = Math.max(shownThrough, after.char === 0 ? after.line - 1 : shownThrough);
	}

	let next: DocPosition | undefined;

	if (rendered < scan.hits.length) next = resume;
	else if (scan.reached) next = resume && comparePositions(resume, scan.reached) >= 0 ? resume : scan.reached;

	if (next && next.line < lines.length) page.next = cursorFor(request.number, next);

	for (const piece of scan.skipped) {
		page.notes.push(
			`the pattern took over 50 ms at line ${piece.line + 1}, char ${piece.char}; the rest of that 8 KB piece was skipped`,
		);
	}

	const mayMiss = scan.partial && mayReachBeyondContext(pattern);

	if (mayMiss) page.notes.push(MAY_MISS_NOTE);

	if (scan.ms > SLOW_SEARCH_MS)
		page.notes.push("the search took over 1 s: matches may be missing (this runtime may not stop a slow pattern)");

	if (scan.hits.length === 0) {
		if (page.next) page.lines.push("no line matches so far");
		else
			page.lines.push(
				mayMiss ? "no line matches in the searched pieces; a match may have been missed" : "no line matches",
			);
	}

	return page;
}

export async function openPage(scope: HistoryScope, request: OpenRequest, budget: number, limits: SearchLimits = {}) {
	const entry = scope.index.byNumber.get(request.number);

	if (!entry) {
		const last = scope.index.entries.at(-1)?.number;

		const range =
			last === undefined
				? "it has no entries yet"
				: `its entries are 1 to ${last}, with sub-numbers like 12.1 for calls inside a script`;

		return {
			kind: "error",
			message: `${scope.label} has no entry "${request.number}": ${range}.`,
		} satisfies OpenResult;
	}

	const running = entry.callId !== undefined && scope.running.has(entry.callId);
	const document = stepDocument(scope, entry, running);

	return openDocument(document, `entry ${request.number}`, request, budget, limits, (lines) =>
		headerLine(scope, request.number, lines),
	);
}

async function openDocument(
	document: EntryDocument,
	what: string,
	request: OpenRequest,
	budget: number,
	limits: SearchLimits,
	headerFor: (lines: string[]) => string,
) {
	const lines = document.lines;
	const start = request.cursor ?? { line: 0, char: 0 };

	if (start.line > lines.length) {
		return {
			kind: "error",
			message: `The cursor points past the end of ${what} (${lines.length} lines).`,
		} satisfies OpenResult;
	}

	const header = headerFor(lines);
	const room = budget - Buffer.byteLength(header) - 1;
	let page: OpenPage;

	if (request.pattern) {
		page = await searchPage(lines, document, request, request.pattern, start, room, limits);
	} else if (request.cursor) page = readPage(lines, request.number, start, Math.min(OPEN_PAGE_BYTES, room));
	else page = defaultPage(lines, request.number, room);

	page.lines.unshift(header);

	return { kind: "ok", page } satisfies OpenResult;
}
