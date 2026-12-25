import {
	contentText,
	type HistoryEntry,
	type HistoryIndex,
	nestedCallRecords,
	type NestedCallFacts,
	readIndexedLine,
} from "./session-history-index.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonString,
} from "../../session/session-json.ts";
import type { DocPosition } from "../../text/document-pages.ts";
import { documentItems } from "../../text/pattern-search.ts";
import { formatSize } from "../../text/size-format.ts";

const PI_ARGUMENTS_PER_CALL_KIB = 8;

const PI_ARGUMENTS_PER_SCRIPT_KIB = 32;

export interface ArgumentLines {
	key: string;
	from: number;
	value: DocPosition;
	to: number;
}

export interface EntryDocument {
	lines: string[];
	labels: number[];
	arguments: ArgumentLines[];
}

function plainDocument(lines: string[]) {
	const document: EntryDocument = { lines, labels: [], arguments: [] };

	return document;
}

function addLabel(document: EntryDocument, label: string) {
	document.labels.push(document.lines.length);
	document.lines.push(label);
}

function* contentRuns(document: EntryDocument) {
	const labels = [...document.labels, document.lines.length];
	let from = 0;

	for (const label of labels) {
		if (label > from) yield { from, to: label };
		from = label + 1;
	}
}

export function* searchItems(document: EntryDocument, start: DocPosition) {
	for (const run of contentRuns(document)) {
		if (run.to <= start.line) continue;
		const local = start.line >= run.from ? { line: start.line - run.from, char: start.char } : { line: 0, char: 0 };

		for (const item of documentItems(document.lines.slice(run.from, run.to), local)) {
			yield { ...item, origin: { ...item.origin, line: item.origin.line + run.from } };
		}
	}
}

function imagePlaceholder(block: JsonObject) {
	const data = readJsonString(block.data) ?? "";
	const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
	const type = (readJsonString(block.mimeType) ?? "image/unknown").replace(/^image\//, "");

	return `[image, ${formatSize(Math.max(0, bytes))}, ${type}]`;
}

function contentLines(content: JsonValue | undefined) {
	const plain = readJsonString(content);

	if (plain !== undefined) return plain.split("\n");

	if (!Array.isArray(content)) return [];

	return content.filter(isJsonObject).flatMap((block) => {
		if (block.type === "image") return [imagePlaceholder(block)];

		return block.type === "text" ? (readJsonString(block.text) ?? "").split("\n") : [];
	});
}

function addArguments(document: EntryDocument, args: JsonValue | undefined) {
	addLabel(document, "arguments:");

	if (!isJsonObject(args)) {
		document.lines.push(JSON.stringify(args ?? {}));

		return;
	}

	document.arguments = Object.entries(args).map(([key, value]) => {
		const text = readJsonString(value) ?? JSON.stringify(value ?? null);
		const from = document.lines.length;

		if (!text.includes("\n")) {
			const name = `${key}: `;
			document.lines.push(`${name}${text}`);

			return { key, from, value: { line: from, char: name.length }, to: from + 1 };
		}

		addLabel(document, `${key}:`);
		document.lines.push(...text.split("\n"));

		return { key, from, value: { line: from + 1, char: 0 }, to: document.lines.length };
	});
}

function lineEntry(index: HistoryIndex, line: number) {
	const value = parseJson(readIndexedLine(index, line));

	if (!isJsonObject(value)) throw new Error(`Session line ${line + 1} of ${index.file} is not a JSON object`);

	return value;
}

function messageOf(entry: JsonObject) {
	return isJsonObject(entry.message) ? entry.message : {};
}

function toolCallArguments(index: HistoryIndex, entry: HistoryEntry) {
	const content = messageOf(lineEntry(index, entry.line)).content;
	const blocks = Array.isArray(content) ? content.filter(isJsonObject) : [];

	return blocks.find((block) => block.type === "toolCall" && readJsonString(block.id) === entry.callId)?.arguments;
}

function toolLines(index: HistoryIndex, entry: HistoryEntry, running: boolean) {
	const document = plainDocument([]);
	addArguments(document, toolCallArguments(index, entry));

	if (!entry.result) {
		addLabel(
			document,
			running
				? "output: none yet, the call is running (its summary shows the output so far)"
				: "output: none recorded yet",
		);

		return document;
	}

	const result = messageOf(lineEntry(index, entry.result.line));
	addLabel(document, entry.result.isError ? "output (error):" : "output:");
	document.lines.push(...contentLines(result.content));

	return document;
}

function nestedArguments(index: HistoryIndex, entry: HistoryEntry, nested: NestedCallFacts) {
	const result = index.byNumber.get(entry.number.split(".")[0])?.result;

	return result && nestedCallRecords(messageOf(lineEntry(index, result.line)))[nested.index]?.arguments;
}

export function entryArguments(index: HistoryIndex, entry: HistoryEntry) {
	if (entry.nested) return nestedArguments(index, entry, entry.nested);

	return entry.kind === "tool" ? toolCallArguments(index, entry) : undefined;
}

function nestedLines(index: HistoryIndex, entry: HistoryEntry, nested: NestedCallFacts) {
	const args = nestedArguments(index, entry, nested);
	const document = plainDocument([]);

	if (args === undefined) {
		addLabel(
			document,
			`arguments: omitted by Pi (${formatSize(nested.argumentsBytes ?? 0)}); Pi keeps at most ${PI_ARGUMENTS_PER_CALL_KIB} KiB of arguments per nested call and ${PI_ARGUMENTS_PER_SCRIPT_KIB} KiB per script`,
		);
	} else addArguments(document, args);

	document.lines.push(`status: ${nested.status}`);

	if (nested.error !== undefined) {
		addLabel(document, "error:");
		document.lines.push(...nested.error.split("\n"));
	}

	addLabel(document, "output: no output recorded (Pi keeps no results of nested calls)");

	return document;
}

function replyLines(index: HistoryIndex, entry: HistoryEntry) {
	const message = messageOf(lineEntry(index, entry.line));
	const text = contentText(message.content);
	const lines = text === "" ? [] : text.split("\n");
	const error = readJsonString(message.errorMessage);

	if (readJsonString(message.stopReason) === "error") lines.push(`error: ${error ?? "error"}`);

	return lines;
}

function plainLines(index: HistoryIndex, entry: HistoryEntry) {
	const record = lineEntry(index, entry.line);

	switch (entry.kind) {
		case "prompt":
			return contentLines(messageOf(record).content);
		case "message":
			return contentLines(record.content);
		case "compaction":
		case "branch-summary":
			return (readJsonString(record.summary) ?? "").split("\n");
		default:
			return [entry.label];
	}
}

export function entryDocument(index: HistoryIndex, entry: HistoryEntry, running: boolean) {
	if (entry.nested) return nestedLines(index, entry, entry.nested);

	switch (entry.kind) {
		case "tool":
			return toolLines(index, entry, running);
		case "reply":
			return plainDocument(replyLines(index, entry));
		default:
			return plainDocument(plainLines(index, entry));
	}
}
