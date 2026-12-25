import {
	documentItems,
	itemPosition,
	scanItems,
	type SearchLimits,
	startSearchClock,
	stopSearchClock,
} from "../../observe/history/pattern-search.ts";
import type { SearchPattern } from "../../observe/history/search-pattern.ts";
import { type ChildJob, RECORDED_COMMAND_BYTES } from "../../child-state/child-state-sidecar.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { formatBinaryBytes, LOG_SIZE_LIMIT_BYTES } from "./background-job-log.ts";
import type { JobLogOpen } from "./job-log-file.ts";
import { GONE_LOG_REASON } from "./job-log-folders.ts";
import {
	contextText,
	CONTEXT_LINE_CHARS,
	CUT,
	CUT_BYTES,
	fitChars,
	type KnownPosition,
	MATCH_WINDOW_CHARS,
	MAX_HITS,
	type PageRow,
	plainRow,
	ROW_OVERHEAD,
	rowBytes,
	rowsBytes,
} from "./job-log-pages.ts";
import { textCharStart } from "./job-log-text.ts";

export interface JobPreface {
	texts: string[];
	commandLines: number;
	log: KnownPosition;
}

export interface PrefacePosition {
	row: number;
	char: number;
}

interface PrefaceRows {
	rows: PageRow[];
	used: number;
	next?: PrefacePosition;
}

const FIRST_COMMAND_ROW = 1;

export function logCutText(job: ChildJob) {
	if (!job.logCuts) return undefined;

	return `log cut ${job.logCuts} time${job.logCuts === 1 ? "" : "s"} at ${formatBinaryBytes(LOG_SIZE_LIMIT_BYTES)}: earlier output was dropped`;
}

function outputLabel(job: ChildJob, opened: JobLogOpen) {
	if (opened.kind === "gone") {
		return `output: its log is gone: ${GONE_LOG_REASON}`;
	}

	if (opened.kind === "unavailable") return `output: log unavailable: ${opened.reason}`;

	if (opened.log.size === 0) return "output: none yet";
	const cut = logCutText(job);

	return cut === undefined ? "output:" : `output (${cut}):`;
}

export function jobPreface(job: ChildJob, opened: JobLogOpen) {
	const command = job.command.split("\n");
	const texts = ["command:", ...command];

	if (job.commandCut) texts.push(`(the state file keeps the first ${RECORDED_COMMAND_BYTES / 1024} KB of the command)`);
	texts.push(outputLabel(job, opened));

	return {
		texts,
		commandLines: command.length,
		log: { offset: 0, line: texts.length, mid: false },
	} satisfies JobPreface;
}

function charEnd(text: string, at: number) {
	const code = text.charCodeAt(at);

	return code >= 0xd800 && code <= 0xdbff && at + 1 < text.length ? at + 2 : at + 1;
}

// WARNING: take at least one character, or a page too small for one never moves on.
function fitAtLeastOne(text: string, from: number, avail: number) {
	return Math.max(fitChars(text, from, avail), charEnd(text, from));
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
		const to = fitAtLeastOne(text, char, avail);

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

function excerpt(text: string, hit: { char: number; length: number }) {
	if (text.length <= CONTEXT_LINE_CHARS) return escapeControl(text);
	const first = textCharStart(text, Math.max(0, hit.char - MATCH_WINDOW_CHARS));
	const last = Math.min(text.length, hit.char + Math.max(1, hit.length) + MATCH_WINDOW_CHARS);

	return `${first > 0 ? CUT : ""}${escapeControl(text.slice(first, last))}${last < text.length ? CUT : ""}`;
}

export interface CommandSearch {
	preface: JobPreface;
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
	const { texts, commandLines } = search.preface;
	const lines = texts.slice(FIRST_COMMAND_ROW, FIRST_COMMAND_ROW + commandLines);
	const start = Math.max(0, from - FIRST_COMMAND_ROW);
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
		const row = at.line + FIRST_COMMAND_ROW;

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
	const { texts } = search.preface;
	const found = await commandHits(search, from, limits);
	const result: CommandHits = { rows: [], used: 0, hits: found.hits.size, notes: [] };
	let shownThrough = from - 1;

	if (!found.whole) result.notes.push("the pattern took too long on the command: matches in it may be missing");

	for (const [row, hit] of found.hits) {
		if (row <= shownThrough) continue;
		const first = Math.max(shownThrough + 1, row - search.context);
		const last = Math.min(texts.length - 1, row + search.context);
		let block: PageRow[] = first > shownThrough + 1 && result.rows.length > 0 ? [plainRow("--")] : [];

		for (let context = first; context <= last; context++) {
			const text = context === row ? excerpt(texts[row], hit) : contextText(texts[context]);
			block.push({ kind: "line", number: context + 1, text });
		}

		if (result.used + rowsBytes(block, page.width) > page.room) {
			if (result.rows.length > 0) {
				result.next = { row, char: 0 };
				break;
			}

			const text = excerpt(texts[row], hit);
			const to = fitAtLeastOne(text, 0, page.room - page.width - ROW_OVERHEAD - CUT_BYTES);
			block = [{ kind: "line", number: row + 1, text: `${text.slice(0, to)}${to < text.length ? CUT : ""}` }];
		}

		result.rows.push(...block);
		result.used += rowsBytes(block, page.width);
		shownThrough = Math.max(row, last);
	}

	return result;
}
