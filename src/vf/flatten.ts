import { getEntries } from "../session/session.ts";
import {
	isJsonObject,
	readJsonObject,
	readJsonString,
	type JsonObject,
	type JsonValue,
} from "../session/session-json.ts";

export const TRACE_BLOCK_LIMIT = 4096;

export const TRACE_TOTAL_BUDGET = 24_000;

const EMPTY_TRACE_SENTINEL = "(no trajectory data)";

function activeBranch(entries: readonly JsonValue[]) {
	const byId = new Map<string, JsonObject>();
	let leaf: JsonObject | undefined;

	for (const entry of entries) {
		const id = isJsonObject(entry) ? readJsonString(entry.id) : undefined;

		if (!isJsonObject(entry) || id === undefined) continue;
		byId.set(id, entry);
		leaf = entry;
	}

	const leafFirst = new Set<JsonObject>();

	for (let current = leaf; current && !leafFirst.has(current);) {
		leafFirst.add(current);
		const parentId = readJsonString(current.parentId);
		current = parentId === undefined ? undefined : byId.get(parentId);
	}

	return [...leafFirst].toReversed();
}

function textOrEmpty(value: JsonValue | undefined) {
	return readJsonString(value) ?? "";
}

function markLines(marker: string, text: string) {
	return text.split("\n").map((line) => `${marker} ${line}`);
}

function editDiff(args: JsonObject) {
	const edits = Array.isArray(args.edits) ? args.edits : [args];

	return edits
		.map(readJsonObject)
		.flatMap((edit) => markLines("-", textOrEmpty(edit.oldText)).concat(markLines("+", textOrEmpty(edit.newText))))
		.join("\n");
}

function toolCallText(name: string, args: JsonObject) {
	const command = readJsonString(args.command) ?? readJsonString(args.cmd);

	if (command !== undefined) return command;
	const code = readJsonString(args.code);

	if (code !== undefined) return `${name}\n${code}`;

	if (name === "edit") return `edit ${textOrEmpty(args.path)}\n${editDiff(args)}`;

	if (name === "write")
		return `write ${textOrEmpty(args.path)}\n${markLines("+", textOrEmpty(args.content)).join("\n")}`;

	if (name.includes("patch")) return `${name}\n${textOrEmpty(args.input ?? args.patch)}`;

	return `${name} ${JSON.stringify(args)}`;
}

function commandBlock(text: string) {
	return `[Command] ${text.trimEnd()}`;
}

function assistantBlocks(content: JsonValue | undefined) {
	const blocks: string[] = [];

	if (!Array.isArray(content)) return blocks;

	for (const raw of content) {
		const block = readJsonObject(raw);
		const text = readJsonString(block.text);
		const name = readJsonString(block.name);

		if (block.type === "text" && text !== undefined && text.trim() !== "") blocks.push(text);
		else if (block.type === "toolCall" && name !== undefined)
			blocks.push(commandBlock(toolCallText(name, readJsonObject(block.arguments))));
	}

	return blocks;
}

function contentBlocks(prefix: string, content: JsonValue | undefined) {
	const parts = Array.isArray(content) ? content.map(readJsonObject) : [{ type: "text", text: content }];
	const texts: string[] = [];
	const images: string[] = [];

	for (const part of parts) {
		const text = part.type === "text" ? textOrEmpty(part.text) : "";

		if (text.trim() !== "") texts.push(text);

		if (part.type === "image") images.push(`[Image omitted: ${readJsonString(part.mimeType) ?? "unknown"}]`);
	}

	return texts.length > 0 ? [`${prefix}${texts.join("\n")}`, ...images] : images;
}

function messageBlocks(message: JsonObject) {
	switch (message.role) {
		case "user":
			return contentBlocks("[User] ", message.content);
		case "assistant":
			return assistantBlocks(message.content);
		case "toolResult":
			return contentBlocks("[Output]\n", message.content);
		case "bashExecution":
			return [commandBlock(textOrEmpty(message.command)), ...contentBlocks("[Output]\n", message.output)];
		default:
			return [];
	}
}

function entryBlocks(entry: JsonObject) {
	if (entry.type === "message") return messageBlocks(readJsonObject(entry.message));

	return entry.type === "custom_message" ? contentBlocks("", entry.content) : [];
}

const OMITTED = "<omitted>";

function keepHeadAndTail(text: string, limit: number, marker: string) {
	if (text.length <= limit) return text;
	const half = Math.floor((limit - marker.length) / 2);

	return `${text.slice(0, half)}${marker.replace(OMITTED, String(text.length - 2 * half))}${text.slice(text.length - half)}`;
}

function capBlock(text: string) {
	const marker = `\n[... block truncated: ${text.length} chars reduced to head+tail ...]\n`;

	return keepHeadAndTail(text, TRACE_BLOCK_LIMIT, marker);
}

export function flattenSessionTrace(sessionFile: string) {
	const blocks = activeBranch(getEntries(sessionFile)).flatMap(entryBlocks).map(capBlock);

	if (blocks.length === 0) return EMPTY_TRACE_SENTINEL;

	return keepHeadAndTail(
		blocks.join("\n"),
		TRACE_TOTAL_BUDGET,
		`\n[trace truncated: ${OMITTED} chars omitted; total budget ${TRACE_TOTAL_BUDGET} chars applied]\n`,
	);
}
