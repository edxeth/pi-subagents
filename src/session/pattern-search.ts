import { createContext, Script } from "node:vm";

const SEARCH_SLICE_MS = 30;

const PIECE_MS = 50;

const SEARCH_CALL_MS = 50;

const SEARCH_CALL_WALL_MS = 2000;

export const SLOW_SEARCH_MS = 1000;

export const CHUNK_CHARS = 8192;

const CONTEXT_CHARS = 1024;

const FAR_QUANTIFIER = /[*+]|\{\d+(?:,\d*)?\}|\(\?<?[=!]/;

const BACKREFERENCE = /\\[1-9]|\\k</;

const IGNORE_CASE_PREFIX = "(?i)";

export interface SearchPattern {
	search: string;
	source: string;
	flags: string;
}

type CompiledSearch = { kind: "ok"; pattern: SearchPattern } | { kind: "error"; message: string };

export interface DocumentPosition {
	line: number;
	char: number;
}

export interface ItemOrigin {
	line: number;
	char: number;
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

export interface SearchHit {
	item: number;
	index: number;
	length: number;
}

export interface ScanPosition {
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

const ECHO_CHARS = 200;

export function clip(text: string, chars = ECHO_CHARS) {
	return text.length > chars ? `${text.slice(0, chars)}… (${text.length} chars)` : text;
}

function compiled(source: string, flags: string) {
	const pattern = new RegExp(source, flags);
	pattern.test("");
	pattern.test("\u0100");

	return pattern;
}

export function compileSearch(search: string) {
	const ignoreCase = search.startsWith(IGNORE_CASE_PREFIX);
	const source = ignoreCase ? search.slice(IGNORE_CASE_PREFIX.length) : search;
	const flags = ignoreCase ? "gim" : "gm";

	if (source === "") return { kind: "error", message: "search is empty: give a pattern" } satisfies CompiledSearch;

	try {
		const unicode = compiled(source, `${flags}u`);

		return { kind: "ok", pattern: { search, source, flags: unicode.flags } } satisfies CompiledSearch;
	} catch {
		try {
			const plain = compiled(source, flags);

			return { kind: "ok", pattern: { search, source, flags: plain.flags } } satisfies CompiledSearch;
		} catch (error) {
			const reason = (error instanceof Error ? error.message : String(error)).replace(
				`/${source}/`,
				`/${clip(source)}/`,
			);

			return {
				kind: "error",
				message: `search pattern ${JSON.stringify(clip(search))} is not a valid JavaScript regular expression: ${clip(reason)}`,
			} satisfies CompiledSearch;
		}
	}
}

export const MAY_MISS_NOTE =
	"the text was searched in 8 KB pieces with 1 KB of it on each side, and this pattern can reach further (a quantifier, a lookaround, a backreference or a long pattern): a match that needs more than that may have been missed";

export function mayReachBeyondContext(pattern: SearchPattern) {
	if (pattern.source.length * 2 > CONTEXT_CHARS || BACKREFERENCE.test(pattern.source)) return true;

	return FAR_QUANTIFIER.test(pattern.source.replaceAll(/\\[\s\S]/g, ""));
}

export interface SearchLimits {
	callMs?: number;
	signal?: AbortSignal;
}

export interface SearchClock {
	started: number;
	sliceStart: number;
	workMs: number;
	longestSliceMs: number;
	yieldNow: boolean;
	runs: number;
	callMs: number;
	signal: AbortSignal | undefined;
}

export function startSearchClock(limits: SearchLimits = {}) {
	const now = performance.now();

	return {
		started: now,
		sliceStart: now,
		workMs: 0,
		longestSliceMs: 0,
		yieldNow: false,
		runs: 0,
		callMs: limits.callMs ?? SEARCH_CALL_MS,
		signal: limits.signal,
	} satisfies SearchClock;
}

function sliceLeft(clock: SearchClock) {
	return Math.min(SEARCH_SLICE_MS, clock.callMs - clock.workMs) - (performance.now() - clock.sliceStart);
}

function endSlice(clock: SearchClock) {
	const slice = performance.now() - clock.sliceStart;
	clock.workMs += slice;
	clock.longestSliceMs = Math.max(clock.longestSliceMs, slice);
	clock.sliceStart = performance.now();
}

export async function searchTime(clock: SearchClock) {
	if (clock.signal?.aborted) return false;

	if (sliceLeft(clock) > 0 && !clock.yieldNow) return true;
	clock.yieldNow = false;
	endSlice(clock);

	if (clock.workMs >= clock.callMs || performance.now() - clock.started >= SEARCH_CALL_WALL_MS) return false;
	await new Promise((resolve) => setImmediate(resolve));
	clock.sliceStart = performance.now();

	return !clock.signal?.aborted;
}

export function stopSearchClock(clock: SearchClock) {
	endSlice(clock);

	return performance.now() - clock.started;
}

function runOnce(job: ScanJob, timeout: number) {
	const { context, script } = searchSandbox();
	context.job = job;

	try {
		script.runInContext(context, { timeout });

		return false;
	} catch (error) {
		if (Object.getOwnPropertyDescriptor(Object(error), "code")?.value === "ERR_SCRIPT_EXECUTION_TIMEOUT") return true;

		throw error;
	} finally {
		context.job = undefined;
	}
}

export interface ScanRequest {
	items: SearchItem[];
	groups: number[];
	firstPerGroup: boolean;
	maxHits: number;
}

export interface ScanOutcome {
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

		const fresh =
			clock.runs === 0 || (performance.now() - clock.sliceStart < 1 && clock.callMs - clock.workMs >= PIECE_MS);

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

export function* documentItems(lines: string[], start: DocumentPosition) {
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
	} satisfies DocumentPosition;
}

export function resumePosition(items: SearchItem[], reached: ScanPosition) {
	const item = items[reached.item];

	if (!item) return undefined;

	return itemPosition(item, Math.max(reached.at, item.from));
}
