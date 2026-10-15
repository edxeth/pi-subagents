/**
 * Session transcript flattening for the verified fan-out verifier.
 *
 * Converts a candidate's Pi session JSONL into the linear trace text the
 * LLM verifier scores. The walk follows the `parentId` tree from the active
 * leaf (the most recently appended entry) so abandoned branches never reach
 * the verifier. Block text is capped per block (head+tail) and the whole
 * trace is capped again against a total character budget, because every
 * verifier prompt carries two full traces and the scoring library truncates
 * nothing.
 */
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

export type TraceBlockKind = "text" | "command" | "output" | "image";

export interface TraceBlock {
	kind: TraceBlockKind;
	text: string;
	originalChars: number;
	capped: boolean;
}

export interface TraceBudgetCap {
	totalBudget: number;
	originalChars: number;
	finalChars: number;
	omittedChars: number;
}

export interface FlattenedTrace {
	text: string;
	blocks: TraceBlock[];
	blockLimit: number;
	cappedBlockCount: number;
	/** Entries in the file that are not on the active leaf path (abandoned branches). */
	branchExcludedCount: number;
	/** Entries on the active path dropped by the flatten rules (thinking/system/branch/compaction/bookkeeping). */
	droppedEntryCount: number;
	/** Present only when the total-trace budget forced a deterministic reduction. */
	budgetCap: TraceBudgetCap | null;
}

export interface FlattenTraceOptions {
	/** Per-block head+tail character cap. Default 4096. */
	blockLimit?: number;
	/** Total trace character budget across blocks. Default 24000. */
	totalBudget?: number;
	/** Override the active leaf (defaults to the last entry in the file). */
	activeLeafId?: string | null;
}

/** A trace block before the per-block cap is applied. */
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

/**
 * Ordered root-to-leaf list of entries on the active branch. The active leaf
 * is the last appended entry (Pi's leaf pointer) unless overridden. A missing
 * parentId terminates the walk, so orphaned chains still flatten instead of
 * crashing.
 */
/** Every object entry that carries an id, keyed by that id. */
function indexEntriesById(entries: readonly JsonValue[]): Map<string, JsonObject> {
	const byId = new Map<string, JsonObject>();

	for (const entry of entries) {
		const id = isJsonObject(entry) ? readJsonString(entry.id) : undefined;

		if (isJsonObject(entry) && id !== undefined) byId.set(id, entry);
	}

	return byId;
}

/**
 * The branch tip: the entry named by `activeLeafId`, or the last id-carrying
 * entry when no override was given.
 */
function resolveActiveLeaf(
	entries: readonly JsonValue[],
	byId: Map<string, JsonObject>,
	activeLeafId?: string | null,
): JsonObject | undefined {
	if (activeLeafId != null) return byId.get(activeLeafId);

	for (let i = entries.length - 1; i >= 0; i--) {
		const candidate = entries[i];

		if (isJsonObject(candidate) && readJsonString(candidate.id) !== undefined) return candidate;
	}

	return undefined;
}

export function walkActiveBranch(entries: readonly JsonValue[], activeLeafId?: string | null): JsonObject[] {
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

/** Non-blank text of every `text` block, one per line. Non-object elements carry no text. */
function blockText(blocks: readonly JsonValue[]): string {
	const texts: string[] = [];

	for (const raw of blocks) {
		const block = readJsonObject(raw);
		const text = block.type === "text" ? readJsonString(block.text) : undefined;

		if (text !== undefined && text.trim() !== "") texts.push(text);
	}

	return texts.join("\n");
}

function imageMime(block: JsonObject): string {
	return readJsonString(block.mimeType) ?? "unknown";
}

function contentImages(content: readonly JsonValue[]): JsonObject[] {
	const images: JsonObject[] = [];

	for (const block of content) {
		if (isJsonObject(block) && block.type === "image") images.push(block);
	}

	return images;
}

/** Required text field of a raw edit block; absent means empty. */
function editTextField(value: JsonValue | undefined): string {
	return readJsonString(value) ?? "";
}

function renderEditDiff(args: JsonObject): string {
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

function renderWriteContent(args: JsonObject): string {
	const content = readJsonString(args.content) ?? "";

	return content
		.split("\n")
		.map((line) => `+ ${line}`)
		.join("\n");
}

function shellCommandBlock(command: string): TraceBlockDraft {
	return { kind: "command", text: `[Command] ${command.trimEnd()}` };
}

/** A script cell (codemode, an adapter's exec tool): the tool name, then the script. */
function scriptCommandBlock(name: string, code: string): TraceBlockDraft {
	return { kind: "command", text: `[Command] ${name}\n${code}`.trimEnd() };
}

function editCommandBlock(args: JsonObject): TraceBlockDraft {
	const path = editTextField(args.path);
	const diff = renderEditDiff(args);

	return { kind: "command", text: `[Command] edit ${path}\n${diff}`.trimEnd() };
}

function writeCommandBlock(args: JsonObject): TraceBlockDraft {
	const path = editTextField(args.path);

	return { kind: "command", text: `[Command] write ${path}\n${renderWriteContent(args)}`.trimEnd() };
}

function patchCommandBlock(name: string, args: JsonObject): TraceBlockDraft {
	const input = readJsonString(args.input ?? args.patch) ?? "";

	return { kind: "command", text: `[Command] ${name}\n${input}`.trimEnd() };
}

/** The command block for a call that runs a shell command or a script; undefined for any other tool. */
function shellOrScriptCommandBlock(name: string, args: JsonObject): TraceBlockDraft | undefined {
	const command = readJsonString(args.command) ?? readJsonString(args.cmd);

	if (command !== undefined) return shellCommandBlock(command);
	const code = readJsonString(args.code);

	if (code !== undefined) return scriptCommandBlock(name, code);

	return undefined;
}

/**
 * Map one tool call to its trace command line(s). A shell command (`command`
 * or `cmd`, as in bash or Codex's exec_command) shows the command; a script
 * (`code`, as in codemode or an adapter's exec cell) shows the tool name and
 * the script, since the calls it makes never reach the transcript;
 * edit/write/patch show the target plus a diff-shaped view of the change;
 * other tools show their name and compact arguments so every [Output] block
 * stays attributable to a call.
 */
function toolCallCommandBlocks(name: string, args: JsonObject): TraceBlockDraft[] {
	const executed = shellOrScriptCommandBlock(name, args);

	if (executed) return [executed];

	if (name === "edit") return [editCommandBlock(args)];

	if (name === "write") return [writeCommandBlock(args)];

	if (name.includes("patch")) return [patchCommandBlock(name, args)];

	return [{ kind: "command", text: `[Command] ${name} ${JSON.stringify(args)}`.trimEnd() }];
}

function assistantBlocks(content: JsonValue | undefined): TraceBlockDraft[] {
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
		// thinking blocks are dropped: the verifier scores visible work, not
		// private reasoning blobs.
	}

	return blocks;
}

/** Text then omitted-image blocks of a string or block-array content; `prefix` leads the text. */
function textAndImageBlocks(content: JsonValue | undefined, prefix: string): TraceBlockDraft[] {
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

function toolResultBlocks(message: JsonObject): TraceBlockDraft[] {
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

function bashExecutionBlocks(message: JsonObject): TraceBlockDraft[] {
	const command = readJsonString(message.command)?.trimEnd() ?? "";
	const output = readJsonString(message.output) ?? "";
	const blocks: TraceBlockDraft[] = [{ kind: "command", text: `[Command] ${command}` }];

	if (output.trim() !== "") blocks.push({ kind: "output", text: `[Output]\n${output}` });

	return blocks;
}

function entryBlocks(entry: JsonObject): TraceBlockDraft[] | null {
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

function capHeadTail(text: string, limit: number): CappedText {
	if (text.length <= limit) return { text, capped: false };
	const marker = `\n[... block truncated: ${text.length} chars reduced to head+tail ...]\n`;
	const usable = Math.max(0, limit - marker.length);
	const half = Math.floor(usable / 2);
	const head = text.slice(0, half);
	const tail = text.slice(text.length - half);

	return { text: `${head}${marker}${tail}`, capped: true };
}

function applyTotalBudget(text: string, budget: number): BudgetedText {
	if (text.length <= budget) return { text, cap: null };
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
	};
}

/** The capped blocks of the active path plus the count of unmappable entries. */
interface CappedTraceBlocks {
	blocks: TraceBlock[];
	droppedEntryCount: number;
}

/** Walk the active path into per-block records, capping each block; unmappable entries count as dropped. */
function capTraceBlocks(path: readonly JsonObject[], blockLimit: number): CappedTraceBlocks {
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

	return { blocks, droppedEntryCount };
}

function flattenEntriesToTrace(entries: readonly JsonValue[], options: FlattenTraceOptions = {}): FlattenedTrace {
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
	};
}

export function flattenSessionTrace(sessionFile: string, options: FlattenTraceOptions = {}): FlattenedTrace {
	return flattenEntriesToTrace(getEntries(sessionFile), options);
}
