import { getEntries } from "../session/session.ts";
import {
	isJsonObject,
	readJsonObject,
	readJsonString,
	type JsonObject,
	type JsonValue,
} from "../session/session-json.ts";

export const DEFAULT_TRACE_BLOCK_LIMIT = 4096;

const DEFAULT_TRACE_TOTAL_BUDGET = 24_000;

const EMPTY_TRACE_SENTINEL = "(no trajectory data)";

type TraceBlockKind = "text" | "command" | "output" | "image";

interface TraceBlock {
	kind: TraceBlockKind;
	text: string;
	originalChars: number;
	capped: boolean;
}

interface TraceBudgetCap {
	totalBudget: number;
	originalChars: number;
	finalChars: number;
	omittedChars: number;
}

interface FlattenedTrace {
	text: string;
	blocks: TraceBlock[];
	blockLimit: number;
	cappedBlockCount: number;
	branchExcludedCount: number;
	droppedEntryCount: number;
	budgetCap: TraceBudgetCap | null;
}

export interface FlattenTraceOptions {
	blockLimit?: number;
	totalBudget?: number;
	activeLeafId?: string | null;
}

type TraceBlockDraft = Pick<TraceBlock, "kind" | "text">;

interface CappedText {
	text: string;
	capped: boolean;
}

interface BudgetedText {
	text: string;
	cap: TraceBudgetCap | null;
}

function isMessageEntry(entry: JsonObject): entry is JsonObject & { message: JsonObject } {
	return entry.type === "message" && isJsonObject(entry.message);
}

function indexEntriesById(entries: readonly JsonValue[]) {
	const byId = new Map<string, JsonObject>();

	for (const entry of entries) {
		const id = isJsonObject(entry) ? readJsonString(entry.id) : undefined;

		if (isJsonObject(entry) && id !== undefined) byId.set(id, entry);
	}

	return byId;
}

function resolveActiveLeaf(entries: readonly JsonValue[], byId: Map<string, JsonObject>, activeLeafId?: string | null) {
	if (activeLeafId != null) return byId.get(activeLeafId);

	for (let i = entries.length - 1; i >= 0; i--) {
		const candidate = entries[i];

		if (isJsonObject(candidate) && readJsonString(candidate.id) !== undefined) return candidate;
	}

	return undefined;
}

export function walkActiveBranch(entries: readonly JsonValue[], activeLeafId?: string | null) {
	if (entries.length === 0) return [];
	const byId = indexEntriesById(entries);
	const path: JsonObject[] = [];
	let current: JsonObject | undefined = resolveActiveLeaf(entries, byId, activeLeafId);
	let guard = 0;

	while (current && guard <= entries.length) {
		path.push(current);
		const parentId = readJsonString(current.parentId);

		if (parentId === undefined || parentId === "") break;
		current = byId.get(parentId);
		guard++;
	}

	return path.toReversed();
}

function blockText(blocks: readonly JsonValue[]) {
	const texts: string[] = [];

	for (const raw of blocks) {
		const block = readJsonObject(raw);
		const text = block.type === "text" ? readJsonString(block.text) : undefined;

		if (text !== undefined && text.trim() !== "") texts.push(text);
	}

	return texts.join("\n");
}

function imageMime(block: JsonObject) {
	return readJsonString(block.mimeType) ?? "unknown";
}

function contentImages(content: readonly JsonValue[]) {
	const images: JsonObject[] = [];

	for (const block of content) {
		if (isJsonObject(block) && block.type === "image") images.push(block);
	}

	return images;
}

function editTextField(value: JsonValue | undefined) {
	return readJsonString(value) ?? "";
}

function renderEditDiff(args: JsonObject) {
	const edits = Array.isArray(args.edits) ? args.edits : [{ oldText: args.oldText, newText: args.newText }];
	const parts: string[] = [];

	for (const rawEdit of edits) {
		const edit = readJsonObject(rawEdit);
		const oldText = editTextField(edit.oldText);
		const newText = editTextField(edit.newText);

		for (const line of oldText.split("\n")) parts.push(`- ${line}`);

		for (const line of newText.split("\n")) parts.push(`+ ${line}`);
	}

	return parts.join("\n");
}

function renderWriteContent(args: JsonObject) {
	const content = readJsonString(args.content) ?? "";

	return content
		.split("\n")
		.map((line) => `+ ${line}`)
		.join("\n");
}

function shellCommandBlock(command: string) {
	return { kind: "command", text: `[Command] ${command.trimEnd()}` } satisfies TraceBlockDraft;
}

function scriptCommandBlock(name: string, code: string) {
	return { kind: "command", text: `[Command] ${name}\n${code}`.trimEnd() } satisfies TraceBlockDraft;
}

function editCommandBlock(args: JsonObject) {
	const path = editTextField(args.path);
	const diff = renderEditDiff(args);

	return { kind: "command", text: `[Command] edit ${path}\n${diff}`.trimEnd() } satisfies TraceBlockDraft;
}

function writeCommandBlock(args: JsonObject) {
	const path = editTextField(args.path);

	return {
		kind: "command",
		text: `[Command] write ${path}\n${renderWriteContent(args)}`.trimEnd(),
	} satisfies TraceBlockDraft;
}

function patchCommandBlock(name: string, args: JsonObject) {
	const input = readJsonString(args.input ?? args.patch) ?? "";

	return { kind: "command", text: `[Command] ${name}\n${input}`.trimEnd() } satisfies TraceBlockDraft;
}

function shellOrScriptCommandBlock(name: string, args: JsonObject) {
	const command = readJsonString(args.command) ?? readJsonString(args.cmd);

	if (command !== undefined) return shellCommandBlock(command);
	const code = readJsonString(args.code);

	if (code !== undefined) return scriptCommandBlock(name, code);

	return undefined;
}

function toolCallCommandBlocks(name: string, args: JsonObject) {
	const executed = shellOrScriptCommandBlock(name, args);

	if (executed) return [executed];

	if (name === "edit") return [editCommandBlock(args)];

	if (name === "write") return [writeCommandBlock(args)];

	if (name.includes("patch")) return [patchCommandBlock(name, args)];

	return [{ kind: "command", text: `[Command] ${name} ${JSON.stringify(args)}`.trimEnd() } satisfies TraceBlockDraft];
}

function assistantBlocks(content: JsonValue | undefined) {
	const blocks: TraceBlockDraft[] = [];

	if (!Array.isArray(content)) return blocks;

	for (const raw of content) {
		const block = readJsonObject(raw);
		const text = readJsonString(block.text);
		const name = readJsonString(block.name);

		if (block.type === "text" && text !== undefined && text.trim() !== "") {
			blocks.push({ kind: "text", text });
		} else if (block.type === "toolCall" && name !== undefined) {
			blocks.push(...toolCallCommandBlocks(name, readJsonObject(block.arguments)));
		}
	}

	return blocks;
}

function textAndImageBlocks(content: JsonValue | undefined, prefix: string) {
	const blocks: TraceBlockDraft[] = [];
	const plain = readJsonString(content);

	if (plain !== undefined) {
		if (plain.trim() !== "") blocks.push({ kind: "text", text: `${prefix}${plain}` });
	} else if (Array.isArray(content)) {
		const text = blockText(content);

		if (text) blocks.push({ kind: "text", text: `${prefix}${text}` });

		for (const image of contentImages(content)) {
			blocks.push({ kind: "image", text: `[Image omitted: ${imageMime(image)}]` });
		}
	}

	return blocks;
}

function toolResultBlocks(message: JsonObject) {
	const blocks: TraceBlockDraft[] = [];
	const content = message.content;
	const plain = readJsonString(content);

	if (Array.isArray(content)) {
		const text = blockText(content);

		if (text) blocks.push({ kind: "output", text: `[Output]\n${text}` });

		for (const image of contentImages(content)) {
			blocks.push({ kind: "image", text: `[Image omitted: ${imageMime(image)}]` });
		}
	} else if (plain !== undefined && plain.trim() !== "") {
		blocks.push({ kind: "output", text: `[Output]\n${plain}` });
	}

	return blocks;
}

function bashExecutionBlocks(message: JsonObject) {
	const command = readJsonString(message.command)?.trimEnd() ?? "";
	const output = readJsonString(message.output) ?? "";
	const blocks: TraceBlockDraft[] = [{ kind: "command", text: `[Command] ${command}` }];

	if (output.trim() !== "") blocks.push({ kind: "output", text: `[Output]\n${output}` });

	return blocks;
}

function entryBlocks(entry: JsonObject) {
	if (isMessageEntry(entry)) {
		const message = entry.message;

		switch (message.role) {
			case "user":
				return textAndImageBlocks(message.content, "[User] ");
			case "assistant":
				return assistantBlocks(message.content);
			case "toolResult":
				return toolResultBlocks(message);
			case "bashExecution":
				return bashExecutionBlocks(message);
			default:
		}

		return null;
	}

	if (entry.type === "custom_message") return textAndImageBlocks(entry.content, "");

	return null;
}

function capHeadTail(text: string, limit: number) {
	if (text.length <= limit) return { text, capped: false } satisfies CappedText;
	const marker = `\n[... block truncated: ${text.length} chars reduced to head+tail ...]\n`;
	const usable = Math.max(0, limit - marker.length);
	const half = Math.floor(usable / 2);
	const head = text.slice(0, half);
	const tail = text.slice(text.length - half);

	return { text: `${head}${marker}${tail}`, capped: true } satisfies CappedText;
}

function applyTotalBudget(text: string, budget: number) {
	if (text.length <= budget) return { text, cap: null } satisfies BudgetedText;
	const marker = `\n[trace truncated: <omitted> chars omitted; total budget ${budget} chars applied]\n`;
	const usable = Math.max(0, budget - marker.length);
	const half = Math.floor(usable / 2);
	const head = text.slice(0, half);
	const tail = text.slice(text.length - half);
	const omitted = text.length - head.length - tail.length;
	const finalMarker = marker.replace("<omitted>", String(omitted));

	return {
		text: `${head}${finalMarker}${tail}`,
		cap: {
			totalBudget: budget,
			originalChars: text.length,
			finalChars: head.length + finalMarker.length + tail.length,
			omittedChars: omitted,
		},
	} satisfies BudgetedText;
}

interface CappedTraceBlocks {
	blocks: TraceBlock[];
	droppedEntryCount: number;
}

function capTraceBlocks(path: readonly JsonObject[], blockLimit: number) {
	const blocks: TraceBlock[] = [];
	let droppedEntryCount = 0;

	for (const entry of path) {
		const mapped = entryBlocks(entry);

		if (mapped === null) {
			droppedEntryCount++;
			continue;
		}

		for (const block of mapped) {
			const capped = capHeadTail(block.text, blockLimit);
			blocks.push({
				kind: block.kind,
				text: capped.text,
				originalChars: block.text.length,
				capped: capped.capped,
			});
		}
	}

	return { blocks, droppedEntryCount } satisfies CappedTraceBlocks;
}

function flattenEntriesToTrace(entries: readonly JsonValue[], options: FlattenTraceOptions = {}) {
	const blockLimit = options.blockLimit ?? DEFAULT_TRACE_BLOCK_LIMIT;
	const totalBudget = options.totalBudget ?? DEFAULT_TRACE_TOTAL_BUDGET;
	const path = walkActiveBranch(entries, options.activeLeafId);
	const { blocks, droppedEntryCount } = capTraceBlocks(path, blockLimit);
	const joined = blocks.length > 0 ? blocks.map((block) => block.text).join("\n") : EMPTY_TRACE_SENTINEL;
	const budgeted = applyTotalBudget(joined, totalBudget);

	return {
		text: budgeted.text,
		blocks,
		blockLimit,
		cappedBlockCount: blocks.filter((block) => block.capped).length,
		branchExcludedCount: entries.length - path.length,
		droppedEntryCount,
		budgetCap: budgeted.cap,
	} satisfies FlattenedTrace;
}

export function flattenSessionTrace(sessionFile: string, options: FlattenTraceOptions = {}) {
	return flattenEntriesToTrace(getEntries(sessionFile), options);
}
