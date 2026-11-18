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

const STEP_PREVIEW_CHARS = 100;

export interface SessionStepsContext {
	branchMove?: ChildBranchMove;
	runningToolIds: ReadonlySet<string>;
}

export type SessionStepsRead = { kind: "missing" } | { kind: "ok"; records: string[]; notes: string[] };

interface ParsedLines {
	entries: JsonObject[];
	malformed: number;
	truncatedLast: boolean;
}

function preview(text: string) {
	const line = text.replace(/\s+/g, " ").trim();

	return line.length > STEP_PREVIEW_CHARS ? `${line.slice(0, STEP_PREVIEW_CHARS - 1)}…` : line;
}

function formatBytes(bytes: number) {
	return bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;
}

function entryClock(entry: JsonObject) {
	const at = Date.parse(readJsonString(entry.timestamp) ?? "");

	return Number.isNaN(at) ? "--:--:--" : new Date(at).toISOString().slice(11, 19);
}

function parseLines(text: string) {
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

	return parsed satisfies ParsedLines;
}

function activeLeafId(entries: JsonObject[], branchMove: ChildBranchMove | undefined) {
	const last = entries.findLast((entry) => readJsonString(entry.id) !== undefined);
	const lastId = last ? (readJsonString(last.id) ?? null) : null;

	if (!branchMove || !last) return lastId;
	const lastAt = Date.parse(readJsonString(last.timestamp) ?? "");

	return !Number.isNaN(lastAt) && lastAt > branchMove.at ? lastId : branchMove.leafId;
}

function activeBranch(entries: JsonObject[], leafId: string | null) {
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

	return branch.toReversed() satisfies JsonObject[];
}

function contentText(content: JsonValue | undefined) {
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

function toolOutcomes(branch: JsonObject[]) {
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

	return outcomes satisfies Map<string, ToolOutcome>;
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
	targetIds: string[];
}

function messageRecords(entry: JsonObject, context: StepsBuild) {
	const message = isJsonObject(entry.message) ? entry.message : {};
	const role = readJsonString(message.role) ?? "message";
	const clock = entryClock(entry);
	const id = readJsonString(entry.id);
	const ownIds = id === undefined ? [] : [id];

	if (role === "system" || role === "toolResult") return [] satisfies StepRecord[];

	if (role !== "assistant") {
		const text = contentText(message.content);

		return [{ text: `${clock} ${role}: "${preview(text)}"`, targetIds: ownIds }] satisfies StepRecord[];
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

	return records satisfies StepRecord[];
}

interface StepsBuild {
	outcomes: Map<string, ToolOutcome>;
	running: ReadonlySet<string>;
}

function entryRecords(entry: JsonObject, context: StepsBuild) {
	const clock = entryClock(entry);
	const id = readJsonString(entry.id);
	const targetIds = id === undefined ? [] : [id];

	switch (entry.type) {
		case "message":
			return messageRecords(entry, context) satisfies StepRecord[];
		case "custom_message":
			return [
				{
					text: `${clock} message ${readJsonString(entry.customType) ?? "custom"}: "${preview(contentText(entry.content))}"`,
					targetIds,
				},
			] satisfies StepRecord[];
		case "compaction": {
			const tokens = readJsonNumber(entry.tokensBefore);
			const before = tokens === undefined ? "" : ` (${tokens} tokens before)`;

			return [{ text: `${clock} compaction: earlier context summarized${before}`, targetIds }] satisfies StepRecord[];
		}

		case "branch_summary":
			return [
				{ text: `${clock} branch summary: "${preview(readJsonString(entry.summary) ?? "")}"`, targetIds },
			] satisfies StepRecord[];
		case "model_change":
			return [
				{
					text: `${clock} model → ${readJsonString(entry.provider) ?? "?"}/${readJsonString(entry.modelId) ?? "?"}`,
					targetIds,
				},
			] satisfies StepRecord[];
		case "thinking_level_change":
			return [
				{ text: `${clock} thinking → ${readJsonString(entry.thinkingLevel) ?? "?"}`, targetIds },
			] satisfies StepRecord[];
		default:
			return [] satisfies StepRecord[];
	}
}

function contextEdits(branch: JsonObject[]) {
	const edits = new Map<string, boolean>();

	for (const entry of branch) {
		const targetId = readJsonString(entry.targetId);

		if (entry.type === "context_edit" && targetId !== undefined) edits.set(targetId, entry.replacement === null);
	}

	return edits;
}

function withEditMarks(records: StepRecord[], edits: Map<string, boolean>) {
	return records.map((record) => {
		const edit = record.targetIds.map((id) => edits.get(id)).find((omitted) => omitted !== undefined);

		if (edit === undefined) return record.text;

		return `${record.text} [${edit ? "omitted from" : "replaced in"} context]`;
	});
}

type ActiveBranchRead =
	| { kind: "missing" }
	| {
			kind: "ok";
			header?: JsonObject;
			branch: JsonObject[];
			offBranch: number;
			notes: string[];
	  };

export function readActiveBranch(sessionFile: string, branchMove: ChildBranchMove | undefined) {
	let text: string;

	try {
		text = readFileSync(sessionFile, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { kind: "missing" } satisfies ActiveBranchRead;

		throw error;
	}

	const parsed = parseLines(text);
	const branch = activeBranch(parsed.entries, activeLeafId(parsed.entries, branchMove));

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
	} satisfies ActiveBranchRead;
}

export function readSessionSteps(sessionFile: string, context: SessionStepsContext) {
	const read = readActiveBranch(sessionFile, context.branchMove);

	if (read.kind === "missing") return read satisfies SessionStepsRead;
	const build: StepsBuild = { outcomes: toolOutcomes(read.branch), running: context.runningToolIds };

	const records = withEditMarks(
		read.branch.flatMap((entry) => entryRecords(entry, build)),
		contextEdits(read.branch),
	);

	return { kind: "ok", records, notes: read.notes } satisfies SessionStepsRead;
}
