import type { ChildStateSnapshot } from "../session/child-state-sidecar.ts";
import { entryDocument } from "../session/entry-document.ts";
import type { HistoryEntry, HistoryIndex } from "../session/session-history-index.ts";
import { isJsonObject, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";
import type { DocPosition } from "./document-pages.ts";

const DOCUMENT_CACHE_CHARS = 32 * 1024 * 1024;

export interface HistoryScope {
	index: HistoryIndex;
	active: Set<number>;
	running: Set<string>;
	who: string;
	label: string;
}

export function runningIds(state: Pick<ChildStateSnapshot, "runningTools"> | undefined) {
	return new Set((state?.runningTools ?? []).map((tool) => tool.id));
}

export function formatSize(bytes: number) {
	if (bytes < 1024) return `${bytes} B`;

	return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function seconds(ms: number | undefined) {
	return ms === undefined ? "" : `, ${(ms / 1000).toFixed(1)}s`;
}

function clock(at: number | undefined) {
	return at === undefined ? "--:--:--" : new Date(at).toISOString().slice(11, 19);
}

export function availability(entry: HistoryEntry, running: Set<string>) {
	if (entry.kind === "nested") {
		const states = ["no output recorded"];

		if (entry.nested?.argumentsBytes !== undefined) states.push("arguments omitted");

		return states;
	}

	if (entry.kind !== "tool") return ["complete"];

	if (entry.callId !== undefined && running.has(entry.callId)) return ["running"];
	const result = entry.result;

	if (!result) return ["no result yet"];
	const states: string[] = [];

	if (result.cut)
		states.push(result.fullOutputPath ? `cut by Pi (full output: ${result.fullOutputPath})` : "cut by Pi");

	if (result.nestedIncomplete) states.push("nested record incomplete");

	return states.length > 0 ? states : ["complete"];
}

function outcome(entry: HistoryEntry, running: Set<string>) {
	const result = entry.result;

	if (!result) return entry.callId !== undefined && running.has(entry.callId) ? "running" : "no result yet";
	const size = `${result.exact ? "" : "~"}${formatSize(result.outputBytes)}`;
	const images = result.images > 0 ? `, ${result.images} image${result.images === 1 ? "" : "s"}` : "";

	const error = result.errorPreview === undefined ? "" : `: "${result.errorPreview.slice(0, 200)}"`;

	return `${result.isError ? "error" : "ok"}, ${size}${images}${seconds(result.durationMs)}${error}`;
}

export function entrySummary(entry: HistoryEntry, running: Set<string>) {
	switch (entry.kind) {
		case "prompt":
			return `${entry.label} (${entry.chars ?? 0} chars)`;
		case "reply": {
			const error = entry.error === undefined ? "" : ` error: "${entry.error}"`;

			return `reply: "${entry.label}" (${entry.chars ?? 0} chars)${error}`;
		}

		case "tool":
			return `tool ${entry.name ?? "tool"} ${entry.label} → ${outcome(entry, running)}`;
		case "nested": {
			const nested = entry.nested;
			const error = nested?.error === undefined ? "" : `: "${nested.error.replace(/\s+/g, " ").slice(0, 200)}"`;

			return `tool ${entry.name ?? "tool"} ${entry.label} → ${nested?.status ?? "unknown"}${seconds(nested?.durationMs)}${error}`;
		}

		case "message":
			return `message ${entry.label}`;
		case "compaction":
			return `compaction: ${entry.label}`;
		case "branch-summary":
			return `branch summary: ${entry.label}`;
		case "model":
			return `model → ${entry.label}`;
		default:
			return `thinking → ${entry.label}`;
	}
}

export function isAbandoned(scope: HistoryScope, entry: HistoryEntry) {
	return !scope.active.has(entry.line);
}

const branchEdits = new WeakMap<Set<number>, { count: number; marks: Map<string, boolean> }>();

function activeEdits(scope: HistoryScope) {
	const cached = branchEdits.get(scope.active);

	if (cached?.count === scope.index.edits.length) return cached.marks;
	const marks = new Map<string, boolean>();

	for (const edit of scope.index.edits) if (scope.active.has(edit.line)) marks.set(edit.targetId, edit.omitted);
	branchEdits.set(scope.active, { count: scope.index.edits.length, marks });

	return marks;
}

function editMark(scope: HistoryScope, entry: HistoryEntry) {
	const ids = [scope.index.lineIds[entry.line], entry.result ? scope.index.lineIds[entry.result.line] : undefined];
	const marks = activeEdits(scope);
	const edit = ids.map((id) => (id === undefined ? undefined : marks.get(id))).find((mark) => mark !== undefined);

	return edit === undefined ? "" : ` [${edit ? "omitted from" : "replaced in"} context]`;
}

export function entryLine(scope: HistoryScope, entry: HistoryEntry) {
	const depth = entry.number.split(".").length - 1;
	const abandoned = isAbandoned(scope, entry) ? " · abandoned" : "";

	return `${"  ".repeat(depth)}${entry.number} ${clock(entry.at)} ${entrySummary(entry, scope.running)} · ${availability(entry, scope.running).join(", ")}${abandoned}${editMark(scope, entry)}`;
}

interface CachedDocument {
	lines: string[];
	chars: number;
}

const documents = new Map<string, CachedDocument>();

let cachedChars = 0;

export function documentLines(scope: HistoryScope, entry: HistoryEntry, running: boolean) {
	const key = `${scope.index.generation}|${entry.number}|${entry.result?.line ?? -1}|${running}`;
	const cached = documents.get(key);

	if (cached) return cached.lines;
	const lines = entryDocument(scope.index, entry, running).lines;
	const chars = lines.reduce((sum, line) => sum + line.length + 1, 0);

	if (chars > DOCUMENT_CACHE_CHARS / 4) return lines;
	documents.set(key, { lines, chars });
	cachedChars += chars;

	for (const [stale, value] of documents) {
		if (cachedChars <= DOCUMENT_CACHE_CHARS) break;
		documents.delete(stale);
		cachedChars -= value.chars;
	}

	return lines;
}

export interface CursorPosition extends DocPosition {
	entry: string;
}

export function encodeCursor(cursor: CursorPosition) {
	return Buffer.from(JSON.stringify({ v: 1, e: cursor.entry, l: cursor.line, c: cursor.char })).toString("base64url");
}

export function decodeCursor(token: string) {
	try {
		const value = parseJson(Buffer.from(token, "base64url").toString("utf8"));

		if (!isJsonObject(value) || value.v !== 1) return undefined;
		const entry = readJsonString(value.e);
		const line = readJsonNumber(value.l);
		const char = readJsonNumber(value.c);

		if (entry === undefined || line === undefined || char === undefined || line < 0 || char < 0) return undefined;

		return { entry, line, char } satisfies CursorPosition | undefined;
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}
}
