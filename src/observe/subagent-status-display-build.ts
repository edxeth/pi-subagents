import {
	availability,
	editMark,
	formatSize,
	type HistoryScope,
	isAbandoned,
	stepDocument,
} from "./history/child-history-entries.ts";
import type { PageCut } from "./history/child-history-open.ts";
import { entryArguments } from "./history/entry-document.ts";
import { isPlainObject, plainString } from "../session/plain-json-checks.ts";
import type { HistoryEntry } from "./history/session-history-index.ts";
import { parseJson, type JsonValue } from "../session/session-json.ts";
import {
	CUT_NOTE,
	type DisplayCall,
	type DisplayOutput,
	type DisplayState,
	type DisplayStep,
	type StatusDisplay,
} from "./subagent-status-display.ts";

const CALL_TEXT_CHARS = 200;

const CODE_CHARS = 16 * 1024;

const REPLY_CHARS = 200;

// WARNING: Pi's codemode tool writes these three lines (outcome, wall time, "Output:") above a script's own output.
const SCRIPT_HEADER = /^Script (completed|failed)$/;

const SCRIPT_HEADER_LINES = 3;

export function cut(text: string, chars: number) {
	return text.length > chars ? `${text.slice(0, chars - 1)}…` : text;
}

const CODE_ARGUMENTS = [
	{ key: "command", language: "bash" },
	{ key: "code", language: "javascript" },
];

const PATH_KEYS = ["path", "file_path"];

const CONTENT_KEY = "content";

interface ReadCall {
	call: DisplayCall;
	codeKey?: string;
	shownKeys: readonly string[];
}

function readCall(tool: string, args: JsonValue | undefined) {
	if (args === undefined || (isPlainObject(args) && Object.keys(args).length === 0))
		return { call: { tool }, shownKeys: [] } satisfies ReadCall;

	if (isPlainObject(args)) {
		for (const { key, language } of CODE_ARGUMENTS) {
			const code = plainString(args[key]);

			if (code !== undefined)
				return {
					call: { tool, code: cut(code, CODE_CHARS), language },
					codeKey: key,
					shownKeys: [key],
				} satisfies ReadCall;
		}

		const path = PATH_KEYS.map((key) => plainString(args[key])).find((value) => value !== undefined);

		if (path !== undefined) {
			const content = plainString(args[CONTENT_KEY]);
			const shownKeys = [...PATH_KEYS, CONTENT_KEY];

			return (
				content === undefined
					? { call: { tool, path }, shownKeys }
					: { call: { tool, path, code: cut(content, CODE_CHARS) }, codeKey: CONTENT_KEY, shownKeys }
			) satisfies ReadCall;
		}
	}

	return { call: { tool, text: cut(JSON.stringify(args), CALL_TEXT_CHARS) }, shownKeys: [] } satisfies ReadCall;
}

export function displayCallFromText(tool: string, args: string) {
	try {
		return readCall(tool, parseJson(args)).call;
	} catch (error) {
		if (!(error instanceof SyntaxError)) throw error;

		return { tool, text: cut(args, CALL_TEXT_CHARS) } satisfies DisplayCall;
	}
}

function stepState(entry: HistoryEntry, scope: HistoryScope) {
	if (entry.kind === "nested") {
		const status = entry.nested?.status;

		return (
			status === "error" ? "error" : status === "running" ? "running" : status === "ok" ? "ok" : "none"
		) satisfies DisplayState;
	}

	if (entry.kind !== "tool") return "none" satisfies DisplayState;

	if (entry.callId !== undefined && scope.running.has(entry.callId)) return "running";

	if (!entry.result) return "none";

	return entry.result.isError ? "error" : "ok";
}

function stepNote(entry: HistoryEntry, scope: HistoryScope, state: DisplayState, extra: string | undefined) {
	const result = entry.result;
	const notes: string[] = [];

	if (entry.kind === "tool" && result && state !== "running") {
		const size = `${result.exact ? "" : "~"}${formatSize(result.outputBytes)}`;
		notes.push(state === "error" ? `error · ${size}` : size);
	} else if (entry.kind === "nested" && entry.nested?.error !== undefined) notes.push("error");

	notes.push(...availability(entry, scope.running).filter((note) => note !== "complete" && note !== "running"));

	if (isAbandoned(scope, entry)) notes.push("abandoned");
	const edit = editMark(scope, entry).trim();

	if (edit !== "") notes.push(edit);

	if (extra !== undefined && extra !== "") notes.push(extra);

	return notes.join(" · ");
}

function stepCall(scope: HistoryScope, entry: HistoryEntry) {
	switch (entry.kind) {
		case "tool":
		case "nested":
			return readCall(entry.name ?? "tool", entryArguments(scope.index, entry)).call;
		case "reply":
			return { tool: "reply", text: cut(entry.label, REPLY_CHARS) };
		case "prompt":
			return { tool: "prompt", text: cut(entry.label, REPLY_CHARS) };
		default:
			return { tool: entry.kind, text: cut(entry.label, REPLY_CHARS) };
	}
}

export function displayStep(scope: HistoryScope, entry: HistoryEntry, match?: string, extra?: string) {
	const state = stepState(entry, scope);

	return {
		number: entry.number,
		depth: entry.number.split(".").length - 1,
		call: stepCall(scope, entry),
		state,
		note: stepNote(entry, scope, state, extra),
		match,
	} satisfies DisplayStep;
}

interface Span {
	line: number;
	from: number;
	to: number;
	indent?: string;
}

interface Visible {
	lines: string[];
	cutAt?: number;
}

function beforeCut(span: Span, pageCut: PageCut) {
	if (span.line < pageCut.from.line) return span.to;

	return span.line === pageCut.from.line ? Math.min(span.to, Math.max(span.from, pageCut.from.char)) : undefined;
}

function afterCut(span: Span, pageCut: PageCut) {
	const to = pageCut.to;

	if (to === undefined || span.line < to.line) return undefined;

	if (span.line > to.line) return span.from;
	const start = Math.max(span.from, to.char);

	return start < span.to || to.char === 0 ? start : undefined;
}

function visibleSpans(lines: string[], spans: Span[], pageCut: PageCut | undefined) {
	const shown: Visible = { lines: [] };

	for (const span of spans) {
		const text = lines[span.line] ?? "";
		const indent = span.indent ?? "";

		if (pageCut === undefined) {
			shown.lines.push(indent + text.slice(span.from, span.to));
			continue;
		}

		const head = beforeCut(span, pageCut);
		const headShown = head !== undefined && (head > span.from || span.line < pageCut.from.line);
		const headWhole = headShown && head === span.to;
		const tail = afterCut(span, pageCut);

		if (headShown) shown.lines.push(`${indent}${text.slice(span.from, head)}${head < span.to ? "…" : ""}`);

		if (headWhole) continue;

		if (tail !== span.from) shown.cutAt ??= shown.lines.length;

		if (tail !== undefined) shown.lines.push(`${indent}${tail > span.from ? "…" : ""}${text.slice(tail, span.to)}`);
	}

	return shown;
}

function lineSpans(lines: string[], from: number, to: number, indent?: string) {
	const spans: Span[] = [];

	for (let line = from; line < to; line++) spans.push({ line, from: 0, to: lines[line]?.length ?? 0, indent });

	return spans;
}

interface ArgumentSpans {
	key: string;
	spans: Span[];
	value: Span[];
}

// WARNING: mirrors addArguments in entry-document.ts line for line; change both together.
function argumentSpans(lines: string[], args: JsonValue | undefined) {
	const found: ArgumentSpans[] = [];

	if (!isPlainObject(args)) return found;
	let at = 1;

	for (const [key, value] of Object.entries(args)) {
		const text = plainString(value);

		if (text === undefined || !text.includes("\n")) {
			const span = { line: at, from: 0, to: lines[at]?.length ?? 0 };
			found.push({ key, spans: [span], value: [{ ...span, from: key.length + 2 }] });
			at++;
			continue;
		}

		const count = text.split("\n").length;
		found.push({
			key,
			spans: [{ line: at, from: 0, to: lines[at]?.length ?? 0 }, ...lineSpans(lines, at + 1, at + 1 + count, "  ")],
			value: lineSpans(lines, at + 1, at + 1 + count),
		});
		at += count + 1;
	}

	return found;
}

function markedList(shown: Visible) {
	if (shown.cutAt === undefined) return shown.lines;

	return [...shown.lines.slice(0, shown.cutAt), CUT_NOTE, ...shown.lines.slice(shown.cutAt)];
}

function toolOpen(scope: HistoryScope, entry: HistoryEntry, pageCut: PageCut | undefined, running: boolean) {
	const document = stepDocument(scope, entry, running);
	const lines = document.lines;
	const outputLabel = document.labels.at(-1) ?? lines.length;
	const recorded = entryArguments(scope.index, entry);
	const { call, codeKey, shownKeys }: ReadCall = readCall(entry.name ?? "tool", recorded);
	const args = argumentSpans(lines, recorded);
	const codeSpans = args.find((arg) => arg.key === codeKey)?.value;
	const code = codeSpans === undefined ? undefined : visibleSpans(lines, codeSpans, pageCut);

	const rest = visibleSpans(
		lines,
		args.flatMap((arg) => (shownKeys.includes(arg.key) ? [] : arg.spans)),
		pageCut,
	);

	if (!entry.result) return { code, args: rest, output: undefined, total: 0 };
	let first = outputLabel + 1;

	if (call.language === "javascript" && SCRIPT_HEADER.test(lines[first] ?? "")) first += SCRIPT_HEADER_LINES;
	const output = visibleSpans(lines, lineSpans(lines, first, lines.length), pageCut);

	return { code, args: rest, output, total: lines.length - first };
}

function displayOutput(shown: Visible | undefined, total: number, path?: string) {
	if (shown === undefined) return undefined;
	const lines = [...shown.lines];

	if (shown.cutAt === undefined) while (lines.length > 0 && lines.at(-1)?.trim() === "") lines.pop();

	return {
		lines,
		path,
		cutAt: shown.cutAt,
		total: shown.cutAt === undefined ? lines.length : total,
	} satisfies DisplayOutput;
}

export function openDisplay(scope: HistoryScope, entry: HistoryEntry, name: string, pageCut?: PageCut) {
	const step = displayStep(scope, entry);
	const calls = entry.children.map((child) => displayStep(scope, child));
	const running = entry.callId !== undefined && scope.running.has(entry.callId);

	if (entry.kind !== "tool") {
		const document = stepDocument(scope, entry, running);
		const output = visibleSpans(document.lines, lineSpans(document.lines, 0, document.lines.length), pageCut);

		return {
			kind: "open",
			name,
			step,
			calls: calls.length > 0 ? calls : undefined,
			output: displayOutput(output, document.lines.length),
		} satisfies StatusDisplay;
	}

	const opened = toolOpen(scope, entry, pageCut, running);
	const path = entry.name === "read" && !entry.result?.isError ? step.call.path : undefined;
	const args = markedList(opened.args);

	return {
		kind: "open",
		name,
		step,
		code: opened.code === undefined ? undefined : { ...step.call, code: opened.code.lines.join("\n") },
		codeCutAt: opened.code?.cutAt,
		args: args.length > 0 ? args : undefined,
		calls: calls.length > 0 ? calls : undefined,
		output: displayOutput(opened.output, opened.total, path),
	} satisfies StatusDisplay;
}

export function withPageNotes(display: StatusDisplay, notes: string[], more: string | undefined) {
	if (display.kind !== "open") return display;

	return { ...display, notes: notes.length > 0 ? notes : undefined, more } satisfies StatusDisplay;
}
