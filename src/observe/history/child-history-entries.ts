import type { ChildStateSnapshot } from "../../child-state/child-state-sidecar.ts";
import { entryDocument, type EntryDocument } from "./entry-document.ts";
import type { HistoryEntry, HistoryIndex } from "./session-history-index.ts";
import { formatSize } from "../../text/size-format.ts";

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

function isRunning(entry: HistoryEntry, running: Set<string>) {
	return entry.callId !== undefined && running.has(entry.callId);
}

function seconds(ms: number | undefined) {
	return ms === undefined ? "" : `, ${(ms / 1000).toFixed(1)}s`;
}

function clock(at: number | undefined) {
	return at === undefined ? "--:--:--" : new Date(at).toISOString().slice(11, 19);
}

function pendingState(entry: HistoryEntry, running: Set<string>) {
	return isRunning(entry, running) ? "running" : "no result yet";
}

export function availability(entry: HistoryEntry, running: Set<string>) {
	if (entry.kind === "nested") {
		const states = ["no output recorded"];

		if (entry.nested?.argumentsBytes !== undefined) states.push("arguments omitted");

		return states;
	}

	if (entry.kind !== "tool") return ["complete"];

	const result = entry.result;

	if (!result || isRunning(entry, running)) return [pendingState(entry, running)];
	const states: string[] = [];

	if (result.cut)
		states.push(result.fullOutputPath ? `cut by Pi (full output: ${result.fullOutputPath})` : "cut by Pi");

	if (result.nestedIncomplete) states.push("nested record incomplete");

	return states.length > 0 ? states : ["complete"];
}

function outcome(entry: HistoryEntry, running: Set<string>) {
	const result = entry.result;

	if (!result) return pendingState(entry, running);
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

export function editMark(scope: HistoryScope, entry: HistoryEntry) {
	const lines = scope.index.lines;
	const ids = [lines[entry.line].id, entry.result && lines[entry.result.line].id];
	const marks = activeEdits(scope);
	const edit = ids.map((id) => (id === undefined ? undefined : marks.get(id))).find((mark) => mark !== undefined);

	return edit === undefined ? "" : ` [${edit ? "omitted from" : "replaced in"} context]`;
}

export function entryLine(scope: HistoryScope, entry: HistoryEntry) {
	const depth = entry.number.split(".").length - 1;
	const abandoned = isAbandoned(scope, entry) ? " · abandoned" : "";

	const summary = entrySummary(entry, scope.running);
	const summaryNamesState = entry.kind === "tool" && !entry.result;
	const states = summaryNamesState ? "" : ` · ${availability(entry, scope.running).join(", ")}`;

	return `${"  ".repeat(depth)}${entry.number} ${clock(entry.at)} ${summary}${states}${abandoned}${editMark(scope, entry)}`;
}

interface CachedDocument {
	document: EntryDocument;
	chars: number;
}

const documents = new Map<string, CachedDocument>();

let cachedChars = 0;

export function stepDocument(scope: HistoryScope, entry: HistoryEntry) {
	const running = isRunning(entry, scope.running);
	const key = `${scope.index.generation}|${entry.number}|${entry.result?.line ?? -1}|${running}`;
	const cached = documents.get(key);

	if (cached) return cached.document;
	const document = entryDocument(scope.index, entry, running);
	const chars = document.lines.reduce((sum, line) => sum + line.length + 1, 0);

	if (chars > DOCUMENT_CACHE_CHARS / 4) return document;
	documents.set(key, { document, chars });
	cachedChars += chars;

	for (const [stale, value] of documents) {
		if (cachedChars <= DOCUMENT_CACHE_CHARS) break;
		documents.delete(stale);
		cachedChars -= value.chars;
	}

	return document;
}
