import { readFileSync } from "node:fs";
import type { ChildBranchMove } from "../../child-state/child-state-sidecar.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonString,
} from "../../session/session-json.ts";

interface ParsedLines {
	entries: JsonObject[];
	malformed: number;
	truncatedLast: boolean;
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
