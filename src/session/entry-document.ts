import { contentText, type HistoryEntry, type HistoryIndex, readIndexedLine } from "./session-history-index.ts";
import { type JsonObject, type JsonValue, parseJson } from "./session-json.ts";
import { isPlainObject, plainString } from "./plain-json-checks.ts";

interface EntryDocument {
	lines: string[];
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

function argumentLines(args: JsonValue | undefined) {
	if (!isPlainObject(args)) return [JSON.stringify(args ?? {})];

	return Object.entries(args).flatMap(([key, value]) => {
		const text = plainString(value);

		if (text === undefined) return [`${key}: ${JSON.stringify(value ?? null)}`];

		return text.includes("\n") ? [`${key}:`].concat(text.split("\n")) : [`${key}: ${text}`];
	});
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
	const lines = ["arguments:", ...argumentLines(toolCallArguments(index, entry))];

	if (!entry.result) {
		lines.push(
			running
				? "output: none yet, the call is running (its summary shows the output so far)"
				: "output: none recorded yet",
		);

		return lines;
	}

	const result = messageOf(lineEntry(index, entry.result.line));
	lines.push(entry.result.isError ? "output (error):" : "output:", ...contentLines(result.content));

	return lines;
}

function nestedLines(index: HistoryIndex, entry: HistoryEntry, parent: HistoryEntry) {
	const nested = entry.nested;
	const resultLine = parent.result?.line;

	if (!nested || resultLine === undefined) return ["no record"];
	const record = messageOf(lineEntry(index, resultLine)).nestedCalls;
	const calls = isPlainObject(record) && Array.isArray(record.calls) ? record.calls.filter(isPlainObject) : [];
	const call = calls[nested.index] ?? {};

	const lines =
		call.arguments === undefined
			? [
					`arguments: omitted by Pi (${formatSize(nested.argumentsBytes ?? 0)}); Pi keeps at most 8 KiB of arguments per nested call and 32 KiB per script`,
				]
			: ["arguments:", ...argumentLines(call.arguments)];

	lines.push(`status: ${nested.status}`);

	if (nested.error !== undefined) lines.push("error:", ...nested.error.split("\n"));
	lines.push("output: no output recorded (Pi keeps no results of nested calls)");

	return lines;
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
			return { lines: toolLines(index, entry, running) } satisfies EntryDocument;
		case "nested": {
			const caller = callerOf(index, entry);

			return { lines: caller ? nestedLines(index, entry, caller) : ["no record"] } satisfies EntryDocument;
		}

		case "reply":
			return { lines: replyLines(index, entry) } satisfies EntryDocument;
		default:
			return { lines: plainLines(index, entry) } satisfies EntryDocument;
	}
}
