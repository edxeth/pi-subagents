import { readFileSync } from "node:fs";
import type { ChildBranchMove } from "./child-state-sidecar.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonBoolean,
	readJsonNumber,
	readJsonString,
} from "./session-json.ts";

/** Cap for text and argument previews in a step record, in characters. */
const STEP_PREVIEW_CHARS = 100;

/** What the steps view needs from the child's state file. */
export interface SessionStepsContext {
	/** An operator branch move the session file may not show yet. */
	branchMove?: ChildBranchMove;
	/** Tool calls the child's runtime reports as running. */
	runningToolIds: ReadonlySet<string>;
}

/** Compact records along the active branch, oldest first, with notes about what could not be read. */
export type SessionStepsRead = { kind: "missing" } | { kind: "ok"; records: string[]; notes: string[] };

interface ParsedLines {
	entries: JsonObject[];
	malformed: number;
	truncatedLast: boolean;
}

/** One line, whitespace collapsed, capped. */
function preview(text: string): string {
	const line = text.replace(/\s+/g, " ").trim();

	return line.length > STEP_PREVIEW_CHARS ? `${line.slice(0, STEP_PREVIEW_CHARS - 1)}…` : line;
}

function formatBytes(bytes: number): string {
	return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

/** `HH:MM:SS` (UTC) of an entry, or `--:--:--` when it has no readable time. */
function entryClock(entry: JsonObject): string {
	const at = Date.parse(readJsonString(entry.timestamp) ?? "");

	return Number.isNaN(at) ? "--:--:--" : new Date(at).toISOString().slice(11, 19);
}

/**
 * Parse the session lines. A line Pi is still writing has no newline yet: a
 * last line that does not parse is skipped and reported, like a malformed line
 * in the middle.
 */
function parseLines(text: string): ParsedLines {
	const lines = text.split("\n");
	const parsed: ParsedLines = { entries: [], malformed: 0, truncatedLast: false };

	for (const [index, line] of lines.entries()) {
		if (line.trim() === "") continue;
		let value: JsonValue;

		try {
			value = parseJson(line);
		} catch {
			if (index === lines.length - 1) parsed.truncatedLast = true;
			else parsed.malformed += 1;
			continue;
		}

		if (isJsonObject(value)) parsed.entries.push(value);
		else parsed.malformed += 1;
	}

	return parsed;
}

/**
 * The leaf of the active branch. Pi appends each entry under the current leaf,
 * so the last entry is the leaf, unless the operator moved the branch after it
 * was written: then the move names the leaf until a newer entry exists.
 */
function activeLeafId(entries: JsonObject[], branchMove: ChildBranchMove | undefined): string | null {
	const last = entries.findLast((entry) => readJsonString(entry.id) !== undefined);
	const lastId = last ? (readJsonString(last.id) ?? null) : null;

	if (!branchMove || !last) return lastId;
	const lastAt = Date.parse(readJsonString(last.timestamp) ?? "");

	return !Number.isNaN(lastAt) && lastAt > branchMove.at ? lastId : branchMove.leafId;
}

/** The entries from the root to the leaf. */
function activeBranch(entries: JsonObject[], leafId: string | null): JsonObject[] {
	const byId = new Map<string, JsonObject>();

	for (const entry of entries) {
		const id = readJsonString(entry.id);

		if (id !== undefined) byId.set(id, entry);
	}

	const branch: JsonObject[] = [];
	const seen = new Set<string>();

	for (let id = leafId; id !== null && !seen.has(id);) {
		const entry = byId.get(id);

		if (!entry) break;
		seen.add(id);
		branch.push(entry);
		id = readJsonString(entry.parentId) ?? null;
	}

	return branch.toReversed();
}

/** The text of the text blocks (or a plain string content); thinking and other block types are dropped. */
function contentText(content: JsonValue | undefined): string {
	const plain = readJsonString(content);

	if (plain !== undefined) return plain;

	if (!Array.isArray(content)) return "";

	return content
		.filter(isJsonObject)
		.filter((block) => block.type === "text")
		.map((block) => readJsonString(block.text) ?? "")
		.join(" ");
}

interface ToolOutcome {
	isError: boolean;
	bytes: number;
	text: string;
	entryId?: string;
}

/** Tool results on the branch, by the call id they answer. */
function toolOutcomes(branch: JsonObject[]): Map<string, ToolOutcome> {
	const outcomes = new Map<string, ToolOutcome>();

	for (const entry of branch) {
		const message = isJsonObject(entry.message) ? entry.message : undefined;

		if (entry.type !== "message" || message?.role !== "toolResult") continue;
		const callId = readJsonString(message.toolCallId);

		if (callId === undefined) continue;
		const text = contentText(message.content);
		outcomes.set(callId, {
			isError: readJsonBoolean(message.isError) === true,
			bytes: Buffer.byteLength(text),
			text,
			entryId: readJsonString(entry.id),
		});
	}

	return outcomes;
}

function toolRecord(
	block: JsonObject,
	clock: string,
	outcomes: Map<string, ToolOutcome>,
	running: ReadonlySet<string>,
) {
	const callId = readJsonString(block.id) ?? "";
	const name = readJsonString(block.name) ?? "tool";
	const args = preview(JSON.stringify(block.arguments ?? {}));
	const outcome = outcomes.get(callId);
	let result: string;

	if (outcome?.isError) result = `error, ${formatBytes(outcome.bytes)}: "${preview(outcome.text)}"`;
	else if (outcome) result = `ok, ${formatBytes(outcome.bytes)}`;
	else result = running.has(callId) ? "running" : "no result yet";

	return { text: `${clock} tool ${name} ${args} → ${result}`, targetId: outcome?.entryId };
}

interface StepRecord {
	text: string;
	/** Entry ids a context edit can target that this record shows. */
	targetIds: string[];
}

function messageRecords(entry: JsonObject, context: StepsBuild): StepRecord[] {
	const message = isJsonObject(entry.message) ? entry.message : {};
	const role = readJsonString(message.role) ?? "message";
	const clock = entryClock(entry);
	const id = readJsonString(entry.id);
	const ownIds = id === undefined ? [] : [id];

	// System messages carry the prompt and tool loadout, and tool results belong to their call.
	if (role === "system" || role === "toolResult") return [];

	if (role !== "assistant") {
		const text = contentText(message.content);

		return [{ text: `${clock} ${role}: "${preview(text)}"`, targetIds: ownIds }];
	}

	const records: StepRecord[] = [];
	const text = contentText(message.content);

	if (text.trim() !== "") {
		records.push({ text: `${clock} assistant: "${preview(text)}" (${text.length} chars)`, targetIds: ownIds });
	}

	for (const block of Array.isArray(message.content) ? message.content.filter(isJsonObject) : []) {
		if (block.type !== "toolCall") continue;
		const tool = toolRecord(block, clock, context.outcomes, context.running);
		records.push({ text: tool.text, targetIds: tool.targetId === undefined ? ownIds : [...ownIds, tool.targetId] });
	}

	if (readJsonString(message.stopReason) === "error") {
		const error = readJsonString(message.errorMessage) ?? "error";
		records.push({ text: `${clock} assistant error: "${preview(error)}"`, targetIds: ownIds });
	}

	return records;
}

interface StepsBuild {
	outcomes: Map<string, ToolOutcome>;
	running: ReadonlySet<string>;
}

/** The records one entry adds; entries outside the model's work (labels, usage, custom state) add none. */
function entryRecords(entry: JsonObject, context: StepsBuild): StepRecord[] {
	const clock = entryClock(entry);
	const id = readJsonString(entry.id);
	const targetIds = id === undefined ? [] : [id];

	switch (entry.type) {
		case "message":
			return messageRecords(entry, context);
		case "custom_message":
			return [
				{
					text: `${clock} message ${readJsonString(entry.customType) ?? "custom"}: "${preview(contentText(entry.content))}"`,
					targetIds,
				},
			];
		case "compaction": {
			const tokens = readJsonNumber(entry.tokensBefore);
			const before = tokens === undefined ? "" : ` (${tokens} tokens before)`;

			return [{ text: `${clock} compaction: earlier context summarized${before}`, targetIds }];
		}

		case "branch_summary":
			return [{ text: `${clock} branch summary: "${preview(readJsonString(entry.summary) ?? "")}"`, targetIds }];
		case "model_change":
			return [
				{
					text: `${clock} model → ${readJsonString(entry.provider) ?? "?"}/${readJsonString(entry.modelId) ?? "?"}`,
					targetIds,
				},
			];
		case "thinking_level_change":
			return [{ text: `${clock} thinking → ${readJsonString(entry.thinkingLevel) ?? "?"}`, targetIds }];
		default:
			return [];
	}
}

/** Context edits on the branch, latest per target: `true` when the target was omitted, `false` when replaced. */
function contextEdits(branch: JsonObject[]): Map<string, boolean> {
	const edits = new Map<string, boolean>();

	for (const entry of branch) {
		const targetId = readJsonString(entry.targetId);

		if (entry.type === "context_edit" && targetId !== undefined) edits.set(targetId, entry.replacement === null);
	}

	return edits;
}

function withEditMarks(records: StepRecord[], edits: Map<string, boolean>): string[] {
	return records.map((record) => {
		const edit = record.targetIds.map((id) => edits.get(id)).find((omitted) => omitted !== undefined);

		if (edit === undefined) return record.text;

		return `${record.text} [${edit ? "omitted from" : "replaced in"} context]`;
	});
}

/** The entries of a session's active branch, root first, with what the read left out. */
export type ActiveBranchRead =
	| { kind: "missing" }
	| {
			kind: "ok";
			/** The session header line, when the file has one. */
			header?: JsonObject;
			branch: JsonObject[];
			/** Entries with an id that are not on the active branch. */
			offBranch: number;
			notes: string[];
	  };

/**
 * Read a session file and walk its active branch: from the last entry, or from
 * an operator's branch move no newer entry shows yet, back to the root.
 */
export function readActiveBranch(sessionFile: string, branchMove: ChildBranchMove | undefined): ActiveBranchRead {
	let text: string;

	try {
		text = readFileSync(sessionFile, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };

		throw error;
	}

	const parsed = parseLines(text);
	const branch = activeBranch(parsed.entries, activeLeafId(parsed.entries, branchMove));

	// The header line has an id too, but it is not a tree entry.
	const withId = parsed.entries.filter(
		(entry) => entry.type !== "session" && readJsonString(entry.id) !== undefined,
	).length;

	const notes: string[] = [];

	if (parsed.truncatedLast) notes.push("the last line is still being written; it was skipped");

	if (parsed.malformed > 0) notes.push(`${parsed.malformed} malformed lines skipped`);

	return {
		kind: "ok",
		header: parsed.entries.find((entry) => entry.type === "session"),
		branch,
		offBranch: withId - branch.length,
		notes,
	};
}

/**
 * Compact records of what the child did along its active branch, oldest first:
 * tool calls with an argument preview, result size and error flag, reply text
 * previews, prompts and steers, compactions and branch summaries. Thinking
 * blocks are dropped by block type and system messages are left out.
 */
export function readSessionSteps(sessionFile: string, context: SessionStepsContext): SessionStepsRead {
	const read = readActiveBranch(sessionFile, context.branchMove);

	if (read.kind === "missing") return read;
	const build: StepsBuild = { outcomes: toolOutcomes(read.branch), running: context.runningToolIds };

	const records = withEditMarks(
		read.branch.flatMap((entry) => entryRecords(entry, build)),
		contextEdits(read.branch),
	);

	return { kind: "ok", records, notes: read.notes };
}
