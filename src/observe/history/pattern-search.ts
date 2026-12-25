import { createContext, Script } from "node:vm";
import type { DocPosition } from "../../text/document-pages.ts";
import type { SearchPattern } from "./search-pattern.ts";

const SEARCH_SLICE_MS = 30;

const PIECE_MS = 50;

const SEARCH_CALL_MS = 50;

const SEARCH_CALL_WALL_MS = 2000;

const SLOW_SEARCH_MS = 1000;

export const CHUNK_CHARS = 8192;

const CONTEXT_CHARS = 1024;

const DOCUMENT_BATCH_ITEMS = 32;

const FAR_QUANTIFIER = /[*+]|\{\d+(?:,\d*)?\}|\(\?<?[=!]/;

const BACKREFERENCE = /\\[1-9]|\\k</;

interface ItemOrigin extends DocPosition {
	lineStarts: number[];
	partial: boolean;
}

export interface SearchItem {
	text: string;
	from: number;
	until: number;
	openEnd: boolean;
	origin: ItemOrigin;
}

interface SearchHit {
	item: number;
	index: number;
	length: number;
}

interface ScanPosition {
	item: number;
	at: number;
}

interface ScanJob {
	source: string;
	flags: string;
	texts: string[];
	from: number[];
	until: number[];
	openEnd: boolean[];
	groups: number[];
	firstPerGroup: boolean;
	maxHits: number;
	item: number;
	at: number;
	hits: number[];
}

const SCAN_SOURCE = `(() => {
	const job = globalThis.job;
	const re = new RegExp(job.source, job.flags);
	const step = (text, at) => {
		if (re.unicode && at + 1 < text.length) {
			const high = text.charCodeAt(at);
			const low = text.charCodeAt(at + 1);
			if (high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff) return at + 2;
		}
		return at + 1;
	};
	while (job.item < job.texts.length) {
		const item = job.item;
		const text = job.texts[item];
		const from = job.from[item];
		const until = job.until[item];
		if (job.at < from) job.at = from;
		let found = false;
		while (job.at < until) {
			re.lastIndex = job.at;
			const match = re.exec(text);
			if (match === null || match.index >= until) break;
			const length = match[0].length;
			if (match.index < from || (job.openEnd[item] && match.index + length >= text.length)) {
				job.at = step(text, Math.max(match.index, job.at));
				continue;
			}
			job.hits.push(item, match.index, length);
			job.at = length === 0 ? step(text, match.index) : match.index + length;
			if (job.firstPerGroup) {
				found = true;
				break;
			}
			if (job.hits.length >= job.maxHits * 3) return;
		}
		job.item++;
		job.at = -1;
		if (found) while (job.item < job.texts.length && job.groups[job.item] === job.groups[job.item - 1]) job.item++;
	}
})();`;

interface SearchSandbox {
	context: ReturnType<typeof createContext>;
	script: Script;
}

let sandbox: SearchSandbox | undefined;

function searchSandbox() {
	sandbox ??= { context: createContext({}), script: new Script(SCAN_SOURCE) };

	return sandbox;
}

const PIECE_KB = `${CHUNK_CHARS / 1024} KB`;

const SLOW_PATTERN = `the pattern took over ${PIECE_MS} ms`;

export const PARTLY_SEARCHED_NOTE = `partly searched: ${SLOW_PATTERN} on one ${PIECE_KB} piece of it`;

export function skippedPieceNote(where: string) {
	return `${SLOW_PATTERN} at ${where}; the rest of that ${PIECE_KB} piece was skipped`;
}

export function searchNotes(search: { mayMiss: boolean; ms: number }) {
	const notes: string[] = [];

	if (search.mayMiss)
		notes.push(
			`the text was searched in ${PIECE_KB} pieces with ${CONTEXT_CHARS / 1024} KB of it on each side, and this pattern can reach further (a quantifier, a lookaround, a backreference or a long pattern): a match that needs more than that may have been missed`,
		);

	if (search.ms > SLOW_SEARCH_MS)
		notes.push(
			`the search took over ${SLOW_SEARCH_MS / 1000} s: matches may be missing (this runtime may not stop a slow pattern)`,
		);

	return notes;
}

export function mayReachBeyondContext(pattern: SearchPattern) {
	if (pattern.source.length * 2 > CONTEXT_CHARS || BACKREFERENCE.test(pattern.source)) return true;

	return FAR_QUANTIFIER.test(pattern.source.replaceAll(/\\[\s\S]/g, ""));
}

export interface SearchLimits {
	callMs?: number;
	signal?: AbortSignal;
	now?: () => number;
}

interface SearchClock {
	started: number;
	sliceStart: number;
	workMs: number;
	yieldNow: boolean;
	runs: number;
	callMs: number;
	signal: AbortSignal | undefined;
	now: () => number;
}

export function startSearchClock(limits: SearchLimits = {}) {
	const clockNow = limits.now ?? (() => performance.now());
	const now = clockNow();

	return {
		started: now,
		sliceStart: now,
		workMs: 0,
		yieldNow: false,
		runs: 0,
		callMs: limits.callMs ?? SEARCH_CALL_MS,
		signal: limits.signal,
		now: clockNow,
	} satisfies SearchClock;
}

function sliceLeft(clock: SearchClock) {
	return Math.min(SEARCH_SLICE_MS, clock.callMs - clock.workMs) - (clock.now() - clock.sliceStart);
}

function endSlice(clock: SearchClock) {
	const slice = clock.now() - clock.sliceStart;
	clock.workMs += slice;
	clock.sliceStart = clock.now();
}

export async function searchTime(clock: SearchClock) {
	if (clock.signal?.aborted) return false;

	if (sliceLeft(clock) > 0 && !clock.yieldNow) return true;
	clock.yieldNow = false;
	endSlice(clock);

	if (clock.workMs >= clock.callMs || clock.now() - clock.started >= SEARCH_CALL_WALL_MS) return false;
	await new Promise((resolve) => setImmediate(resolve));
	clock.sliceStart = clock.now();

	return !clock.signal?.aborted;
}

export function stopSearchClock(clock: SearchClock) {
	endSlice(clock);

	return clock.now() - clock.started;
}

interface ThrownValue {
	readonly code?: unknown;
}

export function isScriptTimeout(thrown: ThrownValue) {
	return thrown.code === "ERR_SCRIPT_EXECUTION_TIMEOUT";
}

function runOnce(job: ScanJob, timeout: number) {
	const { context, script } = searchSandbox();
	context.job = job;

	try {
		script.runInContext(context, { timeout });

		return false;
	} catch (error) {
		if (isScriptTimeout(Object(error))) return true;

		throw error;
	} finally {
		context.job = undefined;
	}
}

interface ScanRequest {
	items: SearchItem[];
	groups: number[];
	firstPerGroup: boolean;
	maxHits: number;
}

interface ScanOutcome {
	hits: SearchHit[];
	reached: ScanPosition;
	skipped: ScanPosition[];
}

export async function scanItems(pattern: SearchPattern, request: ScanRequest, clock: SearchClock) {
	const job: ScanJob = {
		source: pattern.source,
		flags: pattern.flags,
		texts: request.items.map((item) => item.text),
		from: request.items.map((item) => item.from),
		until: request.items.map((item) => item.until),
		openEnd: request.items.map((item) => item.openEnd),
		groups: request.groups,
		firstPerGroup: request.firstPerGroup,
		maxHits: request.maxHits,
		item: 0,
		at: -1,
		hits: [],
	};

	const skipped: ScanPosition[] = [];

	while (job.item < job.texts.length && job.hits.length < job.maxHits * 3) {
		// WARNING: every call makes its first run, fresh (PIECE_MS, skippable), even when decoding spent its time, or a search never moves on.
		const firstRun = clock.runs === 0 && !clock.signal?.aborted;

		// oxlint-disable-next-line no-await-in-loop -- each slice waits for the previous one's yield
		if (!firstRun && !(await searchTime(clock))) break;
		const startItem = job.item;
		const startAt = Math.max(job.at, job.from[job.item]);

		const fresh = clock.runs === 0 || (clock.now() - clock.sliceStart < 1 && clock.callMs - clock.workMs >= PIECE_MS);

		clock.runs++;
		const timeout = fresh ? PIECE_MS : Math.max(1, Math.floor(sliceLeft(clock)));

		if (!runOnce(job, timeout)) continue;
		const stalled = job.item === startItem && Math.max(job.at, job.from[job.item]) === startAt;

		if (stalled && fresh) {
			skipped.push({ item: job.item, at: startAt });
			job.item++;
			job.at = -1;
		} else {
			clock.yieldNow = true;
		}
	}

	const hits: SearchHit[] = [];

	for (let at = 0; at + 2 < job.hits.length; at += 3) {
		hits.push({ item: job.hits[at], index: job.hits[at + 1], length: job.hits[at + 2] });
	}

	return { hits, reached: { item: job.item, at: job.at }, skipped } satisfies ScanOutcome;
}

interface DocumentText {
	lines: string[];
	starts: number[];
	end: number;
}

function documentText(lines: string[]) {
	const starts: number[] = [];
	let at = 0;

	for (const line of lines) {
		starts.push(at);
		at += line.length + 1;
	}

	return { lines, starts, end: at - 1 } satisfies DocumentText;
}

function lineAt(doc: DocumentText, offset: number) {
	let low = 0;
	let high = doc.starts.length - 1;

	while (low < high) {
		const middle = Math.ceil((low + high) / 2);

		if (doc.starts[middle] <= offset) low = middle;
		else high = middle - 1;
	}

	return low;
}

function codeAt(doc: DocumentText, offset: number) {
	const line = lineAt(doc, offset);
	const char = offset - doc.starts[line];

	return char < doc.lines[line].length ? doc.lines[line].charCodeAt(char) : 10;
}

function isPairSplit(doc: DocumentText, at: number) {
	if (at <= 0 || at >= doc.end) return false;
	const high = codeAt(doc, at - 1);
	const low = codeAt(doc, at);

	return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

function textBetween(doc: DocumentText, from: number, to: number) {
	const first = lineAt(doc, from);
	const parts: string[] = [];
	const lineStarts = [0];

	for (let line = first; line < doc.lines.length && doc.starts[line] <= to; line++) {
		const start = doc.starts[line];

		if (line > first) lineStarts.push(start - from);
		parts.push(
			doc.lines[line].slice(Math.max(from, start) - start, Math.min(to, start + doc.lines[line].length) - start),
		);
	}

	return { text: parts.join("\n"), origin: { line: first, char: from - doc.starts[first], lineStarts } };
}

export function* documentItems(lines: string[], start: DocPosition) {
	if (start.line < 0 || start.line >= lines.length) return;
	const doc = documentText(lines);
	let at = doc.starts[start.line] + Math.max(0, start.char);

	if (start.char > lines[start.line].length) {
		if (start.line + 1 >= lines.length) return;
		at = doc.starts[start.line + 1];
	}

	if (isPairSplit(doc, at)) at++;

	while (at <= doc.end) {
		let end = Math.min(doc.end + 1, at + CHUNK_CHARS);

		if (end <= doc.end) {
			const lineStart = doc.starts[lineAt(doc, end)];

			if (lineStart > at) end = lineStart;
			else if (isPairSplit(doc, end)) end++;
		}

		let from = Math.max(0, at - CONTEXT_CHARS);

		if (isPairSplit(doc, from)) from++;
		let to = Math.min(doc.end, end + CONTEXT_CHARS);

		if (isPairSplit(doc, to)) to++;
		const piece = textBetween(doc, from, to);

		yield {
			text: piece.text,
			from: at - from,
			until: end - from,
			openEnd: to < doc.end,
			origin: { ...piece.origin, partial: from > 0 || to < doc.end },
		} satisfies SearchItem;

		at = end;
	}
}

export function itemPosition(item: SearchItem, index: number) {
	const origin = item.origin;
	let low = 0;
	let high = origin.lineStarts.length - 1;

	while (low < high) {
		const middle = Math.ceil((low + high) / 2);

		if (origin.lineStarts[middle] <= index) low = middle;
		else high = middle - 1;
	}

	return {
		line: origin.line + low,
		char: index - origin.lineStarts[low] + (low === 0 ? origin.char : 0),
	} satisfies DocPosition;
}

interface DocumentSearch {
	hits: Array<DocPosition & { length: number }>;
	skipped: DocPosition[];
	reached?: DocPosition;
	mayMiss: boolean;
	ms: number;
}

export async function searchDocument(
	items: Iterator<SearchItem>,
	pattern: SearchPattern,
	maxHits: number,
	limits: SearchLimits,
) {
	const clock = startSearchClock(limits);
	const found: DocumentSearch = { hits: [], skipped: [], mayMiss: false, ms: 0 };
	let partial = false;

	for (;;) {
		const batch: SearchItem[] = [];

		for (let next = items.next(); !next.done; next = items.next()) {
			batch.push(next.value);
			partial ||= next.value.origin.partial;

			if (batch.length >= DOCUMENT_BATCH_ITEMS) break;
		}

		if (batch.length === 0) break;

		// oxlint-disable-next-line no-await-in-loop -- one batch after the other, each within the call's search time
		const scan = await scanItems(
			pattern,
			{
				items: batch,
				groups: batch.map((_, item) => item),
				firstPerGroup: false,
				maxHits: maxHits - found.hits.length,
			},
			clock,
		);

		for (const hit of scan.hits) found.hits.push({ ...itemPosition(batch[hit.item], hit.index), length: hit.length });

		for (const piece of scan.skipped) found.skipped.push(itemPosition(batch[piece.item], piece.at));
		const stopped = batch[scan.reached.item];

		if (stopped) {
			found.reached = itemPosition(stopped, Math.max(scan.reached.at, stopped.from));
			break;
		}
	}

	found.ms = stopSearchClock(clock);
	found.mayMiss = partial && mayReachBeyondContext(pattern);

	return found;
}
