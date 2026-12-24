import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { ChildBranchMove } from "../../child-state/child-state-sidecar.ts";
import { type JsonObject, type JsonValue } from "../../session/session-json.ts";
import { isPlainObject, plainBoolean, plainNumber, plainString } from "../../session/plain-json-checks.ts";
import { scanSessionLine } from "./session-line-scan.ts";

const READ_BLOCK_BYTES = 4 * 1024 * 1024;

const FIRST_BYTES = 64;

const PREVIEW_CHARS = 300;

const CACHED_FILES = 8;

export type HistoryEntryKind =
	| "prompt"
	| "reply"
	| "tool"
	| "nested"
	| "message"
	| "compaction"
	| "branch-summary"
	| "model"
	| "thinking-level";

export interface ToolResultFacts {
	line: number;
	isError: boolean;
	durationMs?: number;
	outputBytes: number;
	exact: boolean;
	images: number;
	cut: boolean;
	fullOutputPath?: string;
	nestedIncomplete: boolean;
	errorPreview?: string;
}

export interface NestedCallFacts {
	index: number;
	status: string;
	durationMs?: number;
	error?: string;
	argumentsBytes?: number;
}

export interface HistoryEntry {
	number: string;
	kind: HistoryEntryKind;
	line: number;
	at: number | undefined;
	label: string;
	chars?: number;
	callId?: string;
	name?: string;
	result?: ToolResultFacts;
	children: HistoryEntry[];
	nested?: NestedCallFacts;
	error?: string;
}

export interface ContextEdit {
	line: number;
	targetId: string;
	omitted: boolean;
}

export interface HistoryIndex {
	file: string;
	generation: number;
	size: number;
	lineIds: Array<string | undefined>;
	lineParents: Array<string | null | undefined>;
	lineAt: Array<number | undefined>;
	lineStart: number[];
	lineEnd: number[];
	entries: HistoryEntry[];
	byNumber: Map<string, HistoryEntry>;
	edits: ContextEdit[];
	malformed: number;
	partialTail: boolean;
}

interface IndexState {
	index: HistoryIndex;
	firstBytes: Buffer;
	byCallId: Map<string, HistoryEntry>;
	branch?: { key: string; lines: Set<number> };
}

export type HistoryRead =
	| { kind: "missing" }
	| { kind: "ok"; index: HistoryIndex; build: { cold: boolean; ms: number; bytes: number } };

const cache = new Map<string, IndexState>();

let builds = 0;

function preview(text: string) {
	const line = text.replace(/\s+/g, " ").trim();

	return line.length > PREVIEW_CHARS ? `${line.slice(0, PREVIEW_CHARS - 1)}…` : line;
}

export function contentText(content: JsonValue | undefined) {
	const plain = plainString(content);

	if (plain !== undefined) return plain;

	if (!Array.isArray(content)) return "";

	return content
		.filter(isPlainObject)
		.flatMap((block) => (block.type === "text" ? [plainString(block.text) ?? ""] : []))
		.join("\n");
}

function emptyIndex(file: string) {
	builds++;

	return {
		file,
		generation: builds,
		size: 0,
		lineIds: [],
		lineParents: [],
		lineAt: [],
		lineStart: [],
		lineEnd: [],
		entries: [],
		byNumber: new Map(),
		edits: [],
		malformed: 0,
		partialTail: false,
	} satisfies HistoryIndex;
}

function newEntry(state: IndexState, kind: HistoryEntryKind, line: number, label: string) {
	const index = state.index;

	const entry: HistoryEntry = {
		number: String(index.entries.length + 1),
		kind,
		line,
		at: index.lineAt[line],
		label,
		children: [],
	};

	index.entries.push(entry);
	index.byNumber.set(entry.number, entry);

	return entry;
}

function nestedSuffix(callId: string, nestedId: string | undefined, position: number) {
	const prefix = `${callId}/`;

	if (nestedId?.startsWith(prefix)) return nestedId.slice(prefix.length).split("/").join(".");

	return String(position + 1);
}

export function nestedNumber(parentNumber: string, callId: string, nestedId: string) {
	return `${parentNumber}.${nestedSuffix(callId, nestedId, 0)}`;
}

function argsPreview(args: JsonValue | undefined) {
	return preview(JSON.stringify(args ?? {}));
}

function addNested(state: IndexState, call: HistoryEntry, record: JsonValue | undefined) {
	const calls = isPlainObject(record) && Array.isArray(record.calls) ? record.calls.filter(isPlainObject) : [];

	call.children = calls.map((nested, position) => {
		const argumentsBytes = plainNumber(nested.argumentsBytes);

		const entry: HistoryEntry = {
			number: `${call.number}.${nestedSuffix(call.callId ?? "", plainString(nested.id), position)}`,
			kind: "nested",
			line: call.line,
			at: call.at,
			label: nested.arguments === undefined ? "(arguments omitted)" : argsPreview(nested.arguments),
			name: plainString(nested.name) ?? "tool",
			callId: plainString(nested.id),
			children: [],
			nested: {
				index: position,
				status: plainString(nested.status) ?? "unknown",
				durationMs: plainNumber(nested.durationMs),
				error: plainString(nested.error),
				argumentsBytes,
			},
		};

		state.index.byNumber.set(entry.number, entry);

		return entry;
	});
}

function attachResult(
	state: IndexState,
	line: number,
	message: JsonObject,
	scanned: { contentBytes: number; images: number; exact: boolean },
) {
	const callId = plainString(message.toolCallId);
	const call = callId === undefined ? undefined : state.byCallId.get(callId);

	if (!call) return;
	const details = isPlainObject(message.details) ? message.details : {};
	const truncation = isPlainObject(details.truncation) ? details.truncation : {};
	const fullOutputPath = plainString(details.fullOutputPath);
	const nestedCalls = isPlainObject(message.nestedCalls) ? message.nestedCalls : undefined;

	call.result = {
		line,
		isError: plainBoolean(message.isError) === true,
		durationMs: plainNumber(message.durationMs),
		outputBytes: scanned.contentBytes,
		exact: scanned.exact,
		images: scanned.images,
		cut: truncation.truncated === true || details.truncated === true || fullOutputPath !== undefined,
		fullOutputPath,
		nestedIncomplete: nestedCalls !== undefined && nestedCalls.complete === false,
	};

	if (call.result.isError && message.content !== undefined)
		call.result.errorPreview = preview(contentText(message.content));
	addNested(state, call, nestedCalls);
}

function addAssistant(state: IndexState, line: number, message: JsonObject) {
	const text = contentText(message.content);
	const failed = plainString(message.stopReason) === "error";

	if (text.trim() !== "" || failed) {
		const reply = newEntry(state, "reply", line, preview(text));
		reply.chars = text.length;

		if (failed) reply.error = preview(plainString(message.errorMessage) ?? "error");
	}

	for (const block of Array.isArray(message.content) ? message.content.filter(isPlainObject) : []) {
		if (block.type !== "toolCall") continue;
		const call = newEntry(state, "tool", line, argsPreview(block.arguments));
		call.name = plainString(block.name) ?? "tool";
		call.callId = plainString(block.id);

		if (call.callId !== undefined) state.byCallId.set(call.callId, call);
	}
}

function addEntries(
	state: IndexState,
	line: number,
	entry: JsonObject,
	scanned: { contentBytes: number; images: number; exact: boolean },
) {
	const message = isPlainObject(entry.message) ? entry.message : undefined;

	switch (entry.type) {
		case "message": {
			const role = plainString(message?.role) ?? "message";

			if (!message || role === "system") return;

			if (role === "assistant") return addAssistant(state, line, message);

			if (role === "toolResult") return attachResult(state, line, message, scanned);
			const text = contentText(message.content);
			const prompt = newEntry(state, "prompt", line, `${role}: "${preview(text)}"`);
			prompt.chars = text.length;

			return;
		}

		case "custom_message": {
			const text = contentText(entry.content);
			newEntry(state, "message", line, `${plainString(entry.customType) ?? "custom"}: "${preview(text)}"`).chars =
				text.length;

			return;
		}

		case "compaction": {
			const tokens = plainNumber(entry.tokensBefore);
			newEntry(
				state,
				"compaction",
				line,
				`earlier context summarized${tokens === undefined ? "" : ` (${tokens} tokens before)`}`,
			);

			return;
		}

		case "branch_summary":
			newEntry(state, "branch-summary", line, `"${preview(plainString(entry.summary) ?? "")}"`);

			return;
		case "model_change":
			newEntry(state, "model", line, `${plainString(entry.provider) ?? "?"}/${plainString(entry.modelId) ?? "?"}`);

			return;
		case "thinking_level_change":
			newEntry(state, "thinking-level", line, plainString(entry.thinkingLevel) ?? "?");

			return;
		case "context_edit": {
			const targetId = plainString(entry.targetId);

			if (targetId !== undefined) state.index.edits.push({ line, targetId, omitted: entry.replacement === null });

			return;
		}

		default:
	}
}

function addLine(state: IndexState, buf: Buffer, start: number, end: number) {
	const index = state.index;
	const scanned = scanSessionLine(buf.subarray(start, end));
	const line = index.lineStart.length;

	if (!scanned) {
		index.malformed++;

		return;
	}

	const entry = scanned.entry;
	const at = Date.parse(plainString(entry.timestamp) ?? "");
	index.lineStart.push(index.size + start);
	index.lineEnd.push(index.size + end);
	index.lineIds.push(plainString(entry.id));
	index.lineParents.push(plainString(entry.parentId) ?? (entry.parentId === null ? null : undefined));
	index.lineAt.push(Number.isNaN(at) ? undefined : at);
	addEntries(state, line, entry, scanned);
}

function readBytes(fd: number, position: number, length: number) {
	const buf = Buffer.allocUnsafe(length);
	let read = 0;

	while (read < length) {
		const got = readSync(fd, buf, read, length - read, position + read);

		if (got === 0) break;
		read += got;
	}

	return buf.subarray(0, read);
}

function extend(state: IndexState, fd: number, size: number) {
	const index = state.index;
	let pending = Buffer.alloc(0);

	for (let position = index.size; position < size;) {
		const block = readBytes(fd, position, Math.min(READ_BLOCK_BYTES, size - position));

		if (block.length === 0) break;
		position += block.length;
		const buf = pending.length === 0 ? block : Buffer.concat([pending, block]);
		let start = 0;

		for (let newline = buf.indexOf(10); newline >= 0; newline = buf.indexOf(10, start)) {
			if (newline > start) addLine(state, buf, start, newline);
			start = newline + 1;
		}

		index.size += start;
		pending = buf.subarray(start);
	}

	index.partialTail = pending.length > 0;
}

function freshState(file: string, firstBytes: Buffer) {
	return { index: emptyIndex(file), firstBytes, byCallId: new Map() } satisfies IndexState;
}

export function readHistoryIndex(file: string) {
	let size: number;

	try {
		size = statSync(file).size;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { kind: "missing" } satisfies HistoryRead;

		throw error;
	}

	const started = performance.now();
	const fd = openSync(file, "r");

	try {
		const firstBytes = readBytes(fd, 0, Math.min(FIRST_BYTES, size));
		let state = cache.get(file);

		const rewritten =
			!state || size < state.index.size || !firstBytes.subarray(0, state.firstBytes.length).equals(state.firstBytes);

		const cold = rewritten || state === undefined;

		if (!state || rewritten) state = freshState(file, firstBytes);
		else if (state.firstBytes.length < FIRST_BYTES && firstBytes.length > state.firstBytes.length)
			state.firstBytes = firstBytes;
		const before = state.index.size;

		if (size > state.index.size) extend(state, fd, size);
		cache.delete(file);
		cache.set(file, state);

		for (const stale of [...cache.keys()].slice(0, Math.max(0, cache.size - CACHED_FILES))) cache.delete(stale);

		return {
			kind: "ok",
			index: state.index,
			build: { cold, ms: performance.now() - started, bytes: state.index.size - (cold ? 0 : before) },
		} satisfies HistoryRead;
	} finally {
		closeSync(fd);
	}
}

export function readIndexedLine(index: HistoryIndex, line: number) {
	const fd = openSync(index.file, "r");

	try {
		return readBytes(fd, index.lineStart[line], index.lineEnd[line] - index.lineStart[line]).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function leafLine(index: HistoryIndex, branchMove: ChildBranchMove | undefined, byId: Map<string, number>) {
	let last = index.lineIds.length - 1;

	while (last >= 0 && index.lineIds[last] === undefined) last--;

	if (last < 0) return undefined;
	const lastAt = index.lineAt[last];

	if (!branchMove || (lastAt !== undefined && lastAt > branchMove.at)) return last;

	return branchMove.leafId === null ? undefined : byId.get(branchMove.leafId);
}

export function activeBranchLines(index: HistoryIndex, branchMove: ChildBranchMove | undefined) {
	const state = cache.get(index.file);
	const key = `${index.lineIds.length}|${branchMove?.leafId}|${branchMove?.at}`;

	if (state?.index === index && state.branch?.key === key) return state.branch.lines;
	const byId = new Map<string, number>();

	for (const [line, id] of index.lineIds.entries()) if (id !== undefined) byId.set(id, line);
	const lines = new Set<number>();

	for (let line = leafLine(index, branchMove, byId); line !== undefined && !lines.has(line);) {
		lines.add(line);
		const parent = index.lineParents[line];
		line = parent === null || parent === undefined ? undefined : byId.get(parent);
	}

	if (state?.index === index) state.branch = { key, lines };

	return lines;
}
