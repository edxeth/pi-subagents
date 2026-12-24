import type { ChildJob } from "../../child-state/child-state-sidecar.ts";
import type { SearchLimits } from "../../observe/history/pattern-search.ts";
import type { SearchPattern } from "../../observe/history/search-pattern.ts";
import type { DisplayOutput, StatusDisplay } from "../../observe/subagent-status-display.ts";
import { formatSize } from "../../observe/history/child-history-entries.ts";
import { OPEN_PAGE_BYTES, type OpenRequest } from "../../observe/history/child-history-open.ts";
import { jobNote, jobState } from "./child-jobs-view.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { type CursorPosition, encodeCursor } from "../../text/history-cursor.ts";
import { closeJobLog, type JobLogOpen, logIdentity, openJobLog, readLogBytes } from "./job-log-file.ts";
import {
	defaultLogRows,
	formatRows,
	type LogPosition,
	logCursor,
	numberWidth,
	type PageRow,
	plainRow,
	renderLog,
} from "./job-log-pages.ts";
import { GONE_LOG_REASON } from "./job-log-folders.ts";
import { childJobLogPlace, JOB_ID } from "./job-log-place.ts";
import { searchLogRows } from "./job-log-search.ts";
import { type PrefacePosition, prefaceRows, searchCommand } from "./job-preface.ts";
import { NEWLINE, unfinishedTail } from "./job-log-text.ts";

const DISPLAY_LINES = 400;

const DISPLAY_BYTES = 32 * 1024;

const DISPLAY_LINE_CHARS = 1000;

const LOG_ROOM_BYTES = 512;

function logCutText(job: ChildJob) {
	if (!job.logCuts) return undefined;

	return `log cut ${job.logCuts} time${job.logCuts === 1 ? "" : "s"} at 64 MiB: earlier output was dropped`;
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

function prefaceTexts(job: ChildJob, opened: JobLogOpen) {
	const texts = ["command:", ...job.command.split("\n")];

	if (job.commandCut) texts.push("(the state file keeps the first 2 KB of the command)");
	texts.push(outputLabel(job, opened));

	return texts;
}

function sizeText(opened: JobLogOpen) {
	if (opened.kind === "gone") return "log gone";

	return opened.kind === "unavailable" ? `log unavailable: ${opened.reason}` : formatSize(opened.log.size);
}

function jobDisplay(job: ChildJob, name: string, now: number, output: DisplayOutput) {
	const call = { tool: `job ${job.id}`, code: escapeControl(job.command), language: "bash" };

	return {
		kind: "open",
		name,
		title: job.title,
		step: { number: job.id, depth: 0, call, state: jobState(job), note: jobNote(job, now) },
		code: call,
		output,
	} satisfies StatusDisplay;
}

function clipLine(line: string) {
	const text = escapeControl(line);

	return text.length > DISPLAY_LINE_CHARS ? `${text.slice(0, DISPLAY_LINE_CHARS - 1)}…` : text;
}

function clipLastLine(line: string) {
	const text = escapeControl(line);

	if (text.length <= DISPLAY_LINE_CHARS) return text;
	let from = text.length - (DISPLAY_LINE_CHARS - 1);

	if ((text.charCodeAt(from) & 0xfc00) === 0xdc00) from++;

	return `…${text.slice(from)}`;
}

function searchForm(who: string, job: ChildJob) {
	return `subagent_status({ who: ${JSON.stringify(who)}, open: ${JSON.stringify(job.id)}, search: "<pattern>" })`;
}

function tailOutput(job: ChildJob, opened: JobLogOpen, who: string) {
	if (opened.kind === "gone")
		return { lines: [], more: "its log is gone: removed when its session ended" } satisfies DisplayOutput;

	if (opened.kind === "unavailable")
		return { lines: [], more: `log unavailable: ${opened.reason}` } satisfies DisplayOutput;
	const log = opened.log;
	const from = Math.max(0, log.size - DISPLAY_BYTES);
	const raw = readLogBytes(log, from, log.size - from);
	const firstNewline = from > 0 ? raw.indexOf(NEWLINE) : -1;
	const body = raw.subarray(firstNewline + 1, raw.length - unfinishedTail(raw)).toString("utf8");
	const lines = body.endsWith("\n") ? body.slice(0, -1).split("\n") : body === "" ? [] : body.split("\n");
	const earlier = from > 0 || lines.length > DISPLAY_LINES;

	const notes = [
		logCutText(job),
		earlier ? `the log has earlier lines: open it in pages, or search it: ${searchForm(who, job)}` : undefined,
	];

	const more = notes.filter((note) => note !== undefined);

	return {
		lines: lines
			.slice(-DISPLAY_LINES)
			.map((line, index, shown) => (index === shown.length - 1 ? clipLastLine : clipLine)(line)),
		tail: true,
		more: more.length > 0 ? more.join("; ") : undefined,
	} satisfies DisplayOutput;
}

export interface JobOpenTarget {
	who: string;
	label: string;
	name: string;
	sessionFile: string;
	jobs: ChildJob[] | undefined;
	now: number;
}

type JobOpenResult =
	| { kind: "error"; message: string }
	| { kind: "ok"; lines: string[]; next: string | undefined; notes: string[]; display: StatusDisplay };

function findJob(target: JobOpenTarget, number: string) {
	const jobs = target.jobs ?? [];
	const job = JOB_ID.test(number) ? jobs.find((candidate) => candidate.id === number) : undefined;

	if (job) return { kind: "ok", job } as const;
	const known = jobs.length === 0 ? "it lists none" : `it lists ${jobs.map((candidate) => candidate.id).join(", ")}`;

	return {
		kind: "error",
		message: `${target.label} has no job "${number}" in its state file, which keeps its running jobs and its last 5 finished ones: ${known}.`,
	} satisfies JobOpenResult;
}

type PageStart =
	| { kind: "preface"; at: PrefacePosition; fromCursor: boolean }
	| { kind: "log"; at: LogPosition }
	| { kind: "error"; message: string };

function startOver(target: JobOpenTarget, job: ChildJob) {
	return `start over with subagent_status({ who: ${JSON.stringify(target.who)}, open: ${JSON.stringify(job.id)} })`;
}

function pageStart(target: JobOpenTarget, job: ChildJob, opened: JobLogOpen, texts: string[], cursor?: CursorPosition) {
	if (!cursor) return { kind: "preface", at: { row: 0, char: 0 }, fromCursor: false } satisfies PageStart;

	if (!cursor.log) {
		const text = texts[cursor.line];

		if (text !== undefined && cursor.char <= text.length) {
			return { kind: "preface", at: { row: cursor.line, char: cursor.char }, fromCursor: true } satisfies PageStart;
		}

		return {
			kind: "error",
			message: `That cursor is not one of a job log: ${startOver(target, job)}.`,
		} satisfies PageStart;
	}

	if (opened.kind !== "ok") return { kind: "preface", at: { row: 0, char: 0 }, fromCursor: false } satisfies PageStart;
	const log = opened.log;

	// WARNING: a log only grows; one smaller than when the cursor was given was cut or rewritten.
	if (log.size < cursor.log.size || logIdentity(log, cursor.log.offset) !== cursor.log.identity) {
		return {
			kind: "error",
			message: `The log of ${job.id} changed since that cursor was given (it was cut at 64 MiB, replaced or rewritten), so the cursor no longer points where it did: ${startOver(target, job)}.`,
		} satisfies PageStart;
	}

	return { kind: "log", at: { offset: cursor.log.offset, line: cursor.line, mid: cursor.log.mid } } satisfies PageStart;
}

interface JobPage {
	rows: PageRow[];
	notes: string[];
	next?: LogPosition;
	prefaceNext?: PrefacePosition;
}

interface PageContext {
	job: ChildJob;
	opened: JobLogOpen;
	texts: string[];
	room: number;
	width: number;
}

function readPage(page: PageContext, start: Exclude<PageStart, { kind: "error" }>) {
	const log = page.opened.kind === "ok" && page.opened.log.size > 0 ? page.opened.log : undefined;

	if (start.kind === "log") {
		if (!log) return { rows: [], notes: ["end of the log"] } satisfies JobPage;
		const rendered = renderLog(log, start.at, Math.min(OPEN_PAGE_BYTES, page.room));
		const notes = rendered.rows.length === 0 && !rendered.next ? ["end of the log"] : [];

		return { ...rendered, notes } satisfies JobPage;
	}

	const preface = prefaceRows(page.texts, start.at, page.room, page.width);

	const first = { offset: 0, line: page.texts.length, mid: false };
	const left = page.room - preface.used;

	if (preface.next || !log || left < LOG_ROOM_BYTES) {
		const prefaceOnly: JobPage = {
			rows: preface.rows,
			notes: [],
			prefaceNext: preface.next,
			next: preface.next || !log ? undefined : first,
		};

		return prefaceOnly;
	}

	const shown = start.fromCursor
		? renderLog(log, first, Math.min(OPEN_PAGE_BYTES, left), page.width)
		: defaultLogRows(log, first, left);

	return { rows: [...preface.rows, ...shown.rows], notes: [], next: shown.next } satisfies JobPage;
}

async function searchPage(
	page: PageContext,
	start: Exclude<PageStart, { kind: "error" }>,
	request: OpenRequest & { pattern: SearchPattern },
	limits: SearchLimits,
) {
	const result: JobPage = { rows: [], notes: [] };
	let used = 0;
	let shown = 0;

	if (start.kind === "preface") {
		const search = {
			texts: page.texts,
			firstLine: 1,
			lines: page.job.command.split("\n").length,
			pattern: request.pattern,
			context: request.context,
		};

		const command = await searchCommand(search, start.at.row, page, limits);

		result.rows.push(...command.rows);
		result.notes.push(...command.notes);
		used = command.used;
		shown = command.hits;

		if (command.next) return { ...result, prefaceNext: command.next } satisfies JobPage;
	}

	const log = page.opened.kind === "ok" ? page.opened.log : undefined;
	const from = start.kind === "log" ? start.at : { offset: 0, line: page.texts.length, mid: false };

	if (!log || log.size === 0) {
		if (shown === 0) result.rows.push(plainRow("no line matches"));

		return result;
	}

	const search = { job: page.job.id, pattern: request.pattern, context: request.context, earlierHits: shown };

	const found = await searchLogRows(
		log,
		search,
		{ ...from, line: from.line ?? page.texts.length },
		page.room - used,
		limits,
	);

	return {
		rows: [...result.rows, ...found.rows],
		notes: [...result.notes, ...found.notes],
		next: found.next,
	} satisfies JobPage;
}

async function openedPage(
	target: JobOpenTarget,
	job: ChildJob,
	opened: JobLogOpen,
	request: OpenRequest,
	budget: number,
	limits: SearchLimits,
) {
	const named = job.title === undefined ? job.id : `${job.id} (${job.title})`;
	const header = `${target.label} job ${named} · ${jobNote(job, target.now)} · log ${job.logPath} · ${sizeText(opened)}`;
	const room = budget - Buffer.byteLength(header) - 1;
	const texts = prefaceTexts(job, opened);
	const start = pageStart(target, job, opened, texts, request.cursor);

	if (start.kind === "error") return start;
	const context = { job, opened, texts, room, width: numberWidth(texts.length, room) };
	const pattern = request.pattern;
	const page = pattern ? await searchPage(context, start, { ...request, pattern }, limits) : readPage(context, start);
	const body = formatRows(page.rows);
	const paged = request.cursor !== undefined || pattern !== undefined;
	let next: string | undefined;

	if (page.prefaceNext) next = encodeCursor({ entry: job.id, line: page.prefaceNext.row, char: page.prefaceNext.char });
	else if (page.next && opened.kind === "ok") next = logCursor(job.id, opened.log, page.next);
	const output = paged ? { lines: body, more: logCutText(job) } : tailOutput(job, opened, target.who);

	const searchNote =
		!paged && next !== undefined ? [`to find a line without paging: ${searchForm(target.who, job)}`] : [];

	return {
		kind: "ok",
		lines: [header, ...body],
		next,
		notes: [...page.notes, ...searchNote],
		display: jobDisplay(job, target.name, target.now, output),
	} satisfies JobOpenResult;
}

export async function openJobPage(target: JobOpenTarget, request: OpenRequest, budget: number, limits: SearchLimits) {
	const found = findJob(target, request.number);

	if (found.kind === "error") return found;
	const job = found.job;
	const place = childJobLogPlace(target.sessionFile, job);

	if (place.kind === "refused") {
		return {
			kind: "error",
			message: `${target.label}'s state file names ${JSON.stringify(job.logPath)} as the log of ${job.id}, which is not a job log path of this child (${place.expected}); it is not read.`,
		} satisfies JobOpenResult;
	}

	const opened = openJobLog(place.log);

	try {
		return await openedPage(target, job, opened, request, budget, limits);
	} finally {
		if (opened.kind === "ok") closeJobLog(opened.log);
	}
}
