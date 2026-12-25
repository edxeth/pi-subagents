import type { HistoryEntry } from "./session-history-index.ts";
import {
	itemPosition,
	mayReachBeyondContext,
	PARTLY_SEARCHED_NOTE,
	scanItems,
	searchNotes,
	searchTime,
	type SearchItem,
	type SearchLimits,
	startSearchClock,
	stopSearchClock,
} from "../../text/pattern-search.ts";
import type { SearchPattern } from "../../text/search-pattern.ts";
import { searchItems } from "./entry-document.ts";
import { entryLine, type HistoryScope, isAbandoned, stepDocument } from "./child-history-entries.ts";
import { escapeControl } from "../../text/document-pages.ts";

const SNIPPET_CHARS = 120;

const SEARCH_BATCH_CHARS = 256 * 1024;

export type StepRange =
	| { kind: "last"; count: number }
	| { kind: "range"; from: number; fromMember?: string; to: number | undefined };

export function parseSteps(text: string) {
	const range = /^\s*(\d{1,9}(?:\.\d{1,9})*)?\s*-\s*(\d{1,9})?\s*$/.exec(text);
	const single = /^\s*(\d{1,9})\s*$/.exec(text);

	if (single) return { kind: "range", from: Number(single[1]), to: Number(single[1]) } satisfies StepRange;

	if (!range || (range[1] === undefined && range[2] === undefined)) return undefined;

	if (range[1] === undefined) return { kind: "last", count: Number(range[2]) } satisfies StepRange;
	const from = Number(range[1].split(".")[0]);
	const to = range[2] === undefined ? undefined : Number(range[2]);

	return range[1].includes(".")
		? ({ kind: "range", from, fromMember: range[1], to } satisfies StepRange)
		: ({ kind: "range", from, to } satisfies StepRange);
}

function inRange(entry: HistoryEntry, range: StepRange | undefined) {
	if (!range || range.kind === "last") return true;
	const number = Number(entry.number);

	return number >= range.from && (range.to === undefined || number <= range.to);
}

interface ListUnit {
	entry: HistoryEntry;
	top: HistoryEntry;
}

function listUnits(scope: HistoryScope, range: StepRange | undefined, withAbandoned: boolean) {
	const kept = scope.index.entries.filter(
		(entry) => (withAbandoned || !isAbandoned(scope, entry)) && inRange(entry, range),
	);

	const tops = range?.kind === "last" ? kept.slice(Math.max(0, kept.length - range.count)) : kept;
	const units = tops.flatMap((top) => [top, ...top.children].map((entry) => ({ entry, top }) satisfies ListUnit));
	const member = range?.kind === "range" ? range.fromMember : undefined;
	const first = member === undefined ? -1 : units.findIndex((unit) => unit.entry.number === member);

	return first > 0 ? units.slice(first) : units;
}

function continuation(range: StepRange | undefined, next: string) {
	const to = range?.kind === "range" && range.to !== undefined ? String(range.to) : "";

	return `${next}-${to}`;
}

export interface ListRequest {
	range: StepRange | undefined;
	pattern: SearchPattern | undefined;
}

interface ListPage {
	lines: string[];
	shown: Array<{ entry: HistoryEntry; match?: string | undefined; note?: string | undefined }>;
	more?: string;
	notes: string[];
}

function plainList(scope: HistoryScope, range: StepRange | undefined, budget: number) {
	const page: ListPage = { lines: [], shown: [], notes: [] };
	let used = 0;

	for (const unit of listUnits(scope, range, false)) {
		const line = entryLine(scope, unit.entry);
		const bytes = Buffer.byteLength(line) + 1;

		if (used + bytes > budget && page.lines.length > 0) {
			page.more = continuation(range, unit.entry.number);
			break;
		}

		page.lines.push(line);
		page.shown.push({ entry: unit.entry });
		used += bytes;
	}

	return page;
}

function snippet(lines: string[], line: number, char: number, length: number) {
	const text = lines[line] ?? "";
	const from = Math.max(0, char - SNIPPET_CHARS / 2);
	const to = Math.min(text.length, char + Math.max(length, 1) + SNIPPET_CHARS / 2);
	const head = from > 0 ? "…" : "";
	const tail = to < text.length ? "…" : "";

	const found = `${head}${escapeControl(text.slice(from, to))}${tail}`;

	return { text: `match line ${line + 1}: "${found}"`, found };
}

const PARTIAL_NOTE = " · not fully searched: the search time ran out in it; open it with search to search inside";

const SKIPPED_NOTE = ` · ${PARTLY_SEARCHED_NOTE}`;

interface UnitFinding {
	match?: string;
	found?: string;
	skipped: boolean;
}

interface UnitItems {
	readonly unit: number;
	readonly started: boolean;
	readonly partial: boolean;
	linesOf: (unit: number) => string[];
	skipUnit: (unit: number) => void;
	next: () => { unit: number; item: SearchItem } | "document end" | undefined;
}

function unitItems(scope: HistoryScope, units: ListUnit[]) {
	const decoded: string[][] = [];
	let unit = 0;
	let items: Generator<SearchItem> | undefined;
	let partial = false;

	return {
		get unit() {
			return unit;
		},
		get started() {
			return items !== undefined;
		},
		get partial() {
			return partial;
		},
		linesOf: (at: number) => decoded[at],
		skipUnit: (at: number) => {
			if (at !== unit) return;
			items = undefined;
			unit++;
		},
		next: () => {
			if (unit >= units.length) return undefined;

			if (!items) {
				const document = stepDocument(scope, units[unit].entry);
				decoded[unit] = document.lines;
				items = searchItems(document, { line: 0, char: 0 });
			}

			const next = items.next();

			if (!next.done) {
				partial ||= next.value.origin.partial;

				return { unit, item: next.value };
			}

			items = undefined;
			unit++;

			return "document end";
		},
	} satisfies UnitItems;
}

async function searchList(
	scope: HistoryScope,
	request: ListRequest,
	pattern: SearchPattern,
	budget: number,
	limits: SearchLimits,
) {
	const page: ListPage = { lines: [], shown: [], notes: [] };
	const clock = startSearchClock(limits);
	const units = listUnits(scope, request.range, true);
	const source = unitItems(scope, units);
	const findings = new Map<number, UnitFinding>();
	let used = 0;
	let resolved = 0;

	const emit = (unit: number, note = "") => {
		const finding = findings.get(unit);
		const match = finding?.match === undefined ? "" : ` · ${finding.match}`;
		const skipped = finding?.skipped ? SKIPPED_NOTE : "";

		if (match === "" && skipped === "" && note === "") return true;
		const line = `${entryLine(scope, units[unit].entry)}${match}${note}${skipped}`;
		const bytes = Buffer.byteLength(line) + 1;

		if (used + bytes > budget && page.lines.length > 0) {
			page.more = continuation(request.range, units[unit].entry.number);

			return false;
		}

		page.lines.push(line);
		const notes = `${note}${skipped}`.replace(/^ · /, "");
		page.shown.push({ entry: units[unit].entry, match: finding?.found, note: notes === "" ? undefined : notes });
		used += bytes;

		return true;
	};

	while (page.more === undefined) {
		const items: SearchItem[] = [];
		const groups: number[] = [];
		let chars = 0;

		while (chars < SEARCH_BATCH_CHARS) {
			// oxlint-disable-next-line no-await-in-loop -- decoding the next document waits for the time slice
			if (items.length > 0 && !source.started && !(await searchTime(clock))) break;
			const next = source.next();

			if (next === "document end") continue;

			if (!next) break;
			items.push(next.item);
			groups.push(next.unit);
			chars += next.item.text.length;
		}

		// oxlint-disable-next-line no-await-in-loop -- one batch after the other, each within the call's search time
		const scan = await scanItems(pattern, { items, groups, firstPerGroup: true, maxHits: Infinity }, clock);

		for (const hit of scan.hits) {
			const unit = groups[hit.item];
			const at = itemPosition(items[hit.item], hit.index);
			const match = snippet(source.linesOf(unit), at.line, at.char, hit.length);
			findings.set(unit, { skipped: findings.get(unit)?.skipped ?? false, match: match.text, found: match.found });
			source.skipUnit(unit);
		}

		for (const piece of scan.skipped) {
			const unit = groups[piece.item];
			findings.set(unit, { ...findings.get(unit), skipped: true });
		}

		const finished = scan.reached.item >= items.length;
		const frontier = finished ? source.unit : groups[scan.reached.item];

		while (resolved < frontier && emit(resolved)) resolved++;

		if (page.more !== undefined || resolved >= units.length) break;

		if (finished) continue;

		if (resolved > 0) page.more = continuation(request.range, units[resolved].entry.number);
		else if (emit(0, PARTIAL_NOTE) && units.length > 1) page.more = continuation(request.range, units[1].entry.number);

		break;
	}

	const ms = stopSearchClock(clock);

	const mayMiss = source.partial && mayReachBeyondContext(pattern);
	page.notes.push(...searchNotes({ mayMiss, ms }));

	if (page.lines.length === 0 && page.more !== undefined) page.lines.push("no match so far");
	else if (page.lines.length === 0)
		page.lines.push(
			mayMiss ? "no entry matches in the searched pieces; a match may have been missed" : "no entry matches",
		);

	return page;
}

export async function listPage(scope: HistoryScope, request: ListRequest, budget: number, limits: SearchLimits = {}) {
	return request.pattern
		? await searchList(scope, request, request.pattern, budget, limits)
		: plainList(scope, request.range, budget);
}
