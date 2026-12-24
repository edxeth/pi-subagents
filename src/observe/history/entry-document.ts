import { contentText, type HistoryEntry, type HistoryIndex, readIndexedLine } from "./session-history-index.ts";
import { type JsonObject, type JsonValue, parseJson } from "../../session/session-json.ts";
import { isPlainObject, plainString } from "../../session/plain-json-checks.ts";
import { type DocumentPosition, documentItems } from "./pattern-search.ts";

export interface EntryDocument {
	lines: string[];
	labels: number[];
}

function plainDocument(lines: string[]) {
	return { lines, labels: [] } satisfies EntryDocument;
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

export function* searchItems(document: EntryDocument, start: DocumentPosition) {
	for (const run of contentRuns(document)) {
		if (run.to <= start.line) continue;
		const local = start.line >= run.from ? { line: start.line - run.from, char: start.char } : { line: 0, char: 0 };

		for (const item of documentItems(document.lines.slice(run.from, run.to), local)) {
			yield { ...item, origin: { ...item.origin, line: item.origin.line + run.from } };
		}
	}
}

function formatSize(bytes: number) {
	if (bytes < 1024) return `${bytes} B`;

	return bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function imagePlaceholder(block: JsonObject) {
	const data = plainString(block.data) ?? "";
	const bytes = Math.floor((data.length * 3) / 4) - (data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0);
	const type = (plainString(block.mimeType) ?? "image/unknown").replace(/^image\//, "");

	return `[image, ${formatSize(Math.max(0, bytes))}, ${type}]`;
}

function contentLines(content: JsonValue | undefined) {
	const plain = plainString(content);

	if (plain !== undefined) return plain.split("\n");

	if (!Array.isArray(content)) return [];

	return content.filter(isPlainObject).flatMap((block) => {
		if (block.type === "image") return [imagePlaceholder(block)];

		return block.type === "text" ? (plainString(block.text) ?? "").split("\n") : [];
	});
}

function addArguments(document: EntryDocument, args: JsonValue | undefined) {
	addLabel(document, "arguments:");

	if (!isPlainObject(args)) {
		document.lines.push(JSON.stringify(args ?? {}));

		return;
	}

	for (const [key, value] of Object.entries(args)) {
		const text = plainString(value);

		if (text === undefined) document.lines.push(`${key}: ${JSON.stringify(value ?? null)}`);
		else if (!text.includes("\n")) document.lines.push(`${key}: ${text}`);
		else {
			addLabel(document, `${key}:`);
			document.lines.push(...text.split("\n"));
		}
	}
}

function lineEntry(index: HistoryIndex, line: number) {
	const value = parseJson(readIndexedLine(index, line));

	if (!isPlainObject(value)) throw new Error(`Session line ${line + 1} of ${index.file} is not a JSON object`);

	return value;
}

function messageOf(entry: JsonObject) {
	return isPlainObject(entry.message) ? entry.message : {};
}

function toolCallArguments(index: HistoryIndex, entry: HistoryEntry) {
	const content = messageOf(lineEntry(index, entry.line)).content;
	const blocks = Array.isArray(content) ? content.filter(isPlainObject) : [];

	return blocks.find((block) => block.type === "toolCall" && plainString(block.id) === entry.callId)?.arguments;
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

export function entryArguments(index: HistoryIndex, entry: HistoryEntry) {
	if (entry.kind === "tool") return toolCallArguments(index, entry);

	if (entry.kind !== "nested" || !entry.nested) return undefined;
	const resultLine = callerOf(index, entry)?.result?.line;

	if (resultLine === undefined) return undefined;
	const record = messageOf(lineEntry(index, resultLine)).nestedCalls;
	const calls = isPlainObject(record) && Array.isArray(record.calls) ? record.calls.filter(isPlainObject) : [];

	return calls[entry.nested.index]?.arguments;
}

function nestedLines(index: HistoryIndex, entry: HistoryEntry, parent: HistoryEntry) {
	const nested = entry.nested;
	const resultLine = parent.result?.line;

	if (!nested || resultLine === undefined) return plainDocument(["no record"]);
	const record = messageOf(lineEntry(index, resultLine)).nestedCalls;
	const calls = isPlainObject(record) && Array.isArray(record.calls) ? record.calls.filter(isPlainObject) : [];
	const call = calls[nested.index] ?? {};

	const document = plainDocument([]);

	if (call.arguments === undefined) {
		addLabel(
			document,
			`arguments: omitted by Pi (${formatSize(nested.argumentsBytes ?? 0)}); Pi keeps at most 8 KiB of arguments per nested call and 32 KiB per script`,
		);
	} else addArguments(document, call.arguments);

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
	const error = plainString(message.errorMessage);

	if (plainString(message.stopReason) === "error") lines.push(`error: ${error ?? "error"}`);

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
			return (plainString(record.summary) ?? "").split("\n");
		default:
			return [entry.label];
	}
}

function callerOf(index: HistoryIndex, entry: HistoryEntry) {
	return index.byNumber.get(entry.number.split(".")[0]);
}

export function entryDocument(index: HistoryIndex, entry: HistoryEntry, running: boolean) {
	switch (entry.kind) {
		case "tool":
			return toolLines(index, entry, running);
		case "nested": {
			const caller = callerOf(index, entry);

			return caller ? nestedLines(index, entry, caller) : plainDocument(["no record"]);
		}

		case "reply":
			return plainDocument(replyLines(index, entry));
		default:
			return plainDocument(plainLines(index, entry));
	}
}
