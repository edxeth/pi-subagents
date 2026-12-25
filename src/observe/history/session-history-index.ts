import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { ChildBranchMove } from "../../child-state/child-state-sidecar.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "../../session/session-json.ts";
import { activeBranch, type BranchLine, branchLine } from "./active-branch.ts";
import { type ScannedLine, scanSessionLine } from "./session-line-scan.ts";

const READ_BLOCK_BYTES = 4 * 1024 * 1024;

// WARNING: Pi only appends to a session file, except when it migrates one to a newer version; the header holds the version in these bytes.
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

interface IndexedLine extends BranchLine {
	start: number;
	end: number;
}

export interface HistoryIndex {
	file: string;
	generation: number;
	size: number;
	lines: IndexedLine[];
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
	const plain = readJsonString(content);

	if (plain !== undefined) return plain;

	if (!Array.isArray(content)) return "";

	return content
		.filter(isJsonObject)
		.flatMap((block) => (block.type === "text" ? [readJsonString(block.text) ?? ""] : []))
		.join("\n");
}

function emptyIndex(file: string) {
	builds++;

	return {
		file,
		generation: builds,
		size: 0,
		lines: [],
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
		at: index.lines[line].at,
		label,
		children: [],
	};

	index.entries.push(entry);
	index.byNumber.set(entry.number, entry);

	return entry;
}

export function nestedNumber(parentNumber: string, callId: string | undefined, nestedId: string | undefined) {
	const prefix = `${callId}/`;

	return nestedId?.startsWith(prefix)
		? `${parentNumber}.${nestedId.slice(prefix.length).split("/").join(".")}`
		: undefined;
}

export function nestedCallRecords(message: JsonObject) {
	const record = message.nestedCalls;

	return isJsonObject(record) && Array.isArray(record.calls) ? record.calls.filter(isJsonObject) : [];
}

function argsPreview(args: JsonValue | undefined) {
	return preview(JSON.stringify(args ?? {}));
}

function addNested(state: IndexState, call: HistoryEntry, message: JsonObject) {
	call.children = nestedCallRecords(message).map((nested, position) => {
		const callId = readJsonString(nested.id);

		const entry: HistoryEntry = {
			number: nestedNumber(call.number, call.callId, callId) ?? `${call.number}.${position + 1}`,
			kind: "nested",
			line: call.line,
			at: call.at,
			label: nested.arguments === undefined ? "(arguments omitted)" : argsPreview(nested.arguments),
			name: readJsonString(nested.name) ?? "tool",
			callId,
			children: [],
			nested: {
				index: position,
				status: readJsonString(nested.status) ?? "unknown",
				durationMs: readJsonNumber(nested.durationMs),
				error: readJsonString(nested.error),
				argumentsBytes: readJsonNumber(nested.argumentsBytes),
			},
		};

		state.index.byNumber.set(entry.number, entry);

		return entry;
	});
}

function attachResult(state: IndexState, line: number, message: JsonObject, scanned: ScannedLine) {
	const callId = readJsonString(message.toolCallId);
	const call = callId === undefined ? undefined : state.byCallId.get(callId);

	if (!call) return;
	const details = isJsonObject(message.details) ? message.details : {};
	const truncation = isJsonObject(details.truncation) ? details.truncation : {};
	const fullOutputPath = readJsonString(details.fullOutputPath);
	const nestedCalls = isJsonObject(message.nestedCalls) ? message.nestedCalls : undefined;

	call.result = {
		line,
		isError: readJsonBoolean(message.isError) === true,
		durationMs: readJsonNumber(message.durationMs),
		outputBytes: scanned.contentBytes,
		exact: scanned.exact,
		images: scanned.images,
		cut: truncation.truncated === true || details.truncated === true || fullOutputPath !== undefined,
		fullOutputPath,
		nestedIncomplete: nestedCalls !== undefined && nestedCalls.complete === false,
	};

	if (call.result.isError && message.content !== undefined)
		call.result.errorPreview = preview(contentText(message.content));
	addNested(state, call, message);
}

function addAssistant(state: IndexState, line: number, message: JsonObject) {
	const text = contentText(message.content);
	const failed = readJsonString(message.stopReason) === "error";

	if (text.trim() !== "" || failed) {
		const reply = newEntry(state, "reply", line, preview(text));
		reply.chars = text.length;

		if (failed) reply.error = preview(readJsonString(message.errorMessage) ?? "error");
	}

	for (const block of Array.isArray(message.content) ? message.content.filter(isJsonObject) : []) {
		if (block.type !== "toolCall") continue;
		const call = newEntry(state, "tool", line, argsPreview(block.arguments));
		call.name = readJsonString(block.name) ?? "tool";
		call.callId = readJsonString(block.id);

		if (call.callId !== undefined) state.byCallId.set(call.callId, call);
	}
}

function addEntries(state: IndexState, line: number, scanned: ScannedLine) {
	const entry = scanned.entry;
	const message = isJsonObject(entry.message) ? entry.message : undefined;

	switch (entry.type) {
		case "message": {
			const role = readJsonString(message?.role) ?? "message";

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
			newEntry(state, "message", line, `${readJsonString(entry.customType) ?? "custom"}: "${preview(text)}"`).chars =
				text.length;

			return;
		}

		case "compaction": {
			const tokens = readJsonNumber(entry.tokensBefore);
			newEntry(
				state,
				"compaction",
				line,
				`earlier context summarized${tokens === undefined ? "" : ` (${tokens} tokens before)`}`,
			);

			return;
		}

		case "branch_summary":
			newEntry(state, "branch-summary", line, `"${preview(readJsonString(entry.summary) ?? "")}"`);

			return;
		case "model_change":
			newEntry(
				state,
				"model",
				line,
				`${readJsonString(entry.provider) ?? "?"}/${readJsonString(entry.modelId) ?? "?"}`,
			);

			return;
		case "thinking_level_change":
			newEntry(state, "thinking-level", line, readJsonString(entry.thinkingLevel) ?? "?");

			return;
		case "context_edit": {
			const targetId = readJsonString(entry.targetId);

			if (targetId !== undefined) state.index.edits.push({ line, targetId, omitted: entry.replacement === null });

			return;
		}

		default:
	}
}

function addLine(state: IndexState, buf: Buffer, start: number, end: number) {
	const index = state.index;
	const scanned = scanSessionLine(buf.subarray(start, end));

	if (!scanned) {
		index.malformed++;

		return;
	}

	const line = index.lines.length;
	index.lines.push({ ...branchLine(scanned.entry), start: index.size + start, end: index.size + end });
	addEntries(state, line, scanned);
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
	const { start, end } = index.lines[line];
	const fd = openSync(index.file, "r");

	try {
		return readBytes(fd, start, end - start).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

export function activeBranchLines(index: HistoryIndex, branchMove: ChildBranchMove | undefined) {
	const state = cache.get(index.file);
	const key = `${index.lines.length}|${branchMove?.leafId}|${branchMove?.at}`;

	if (state?.index === index && state.branch?.key === key) return state.branch.lines;
	const lines = activeBranch(index.lines, branchMove);

	if (state?.index === index) state.branch = { key, lines };

	return lines;
}
