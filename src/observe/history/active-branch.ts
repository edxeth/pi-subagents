import { readFileSync } from "node:fs";
import type { ChildBranchMove } from "../../child-state/child-state-sidecar.ts";
import { isPlainObject, plainString } from "../../session/plain-json-checks.ts";
import { type JsonObject, type JsonValue, parseJson } from "../../session/session-json.ts";

export interface BranchLine {
	id: string | undefined;
	parentId: string | undefined;
	at: number | undefined;
}

export function branchLine(entry: JsonObject) {
	const at = Date.parse(plainString(entry.timestamp) ?? "");

	return {
		id: plainString(entry.id),
		parentId: plainString(entry.parentId),
		at: Number.isNaN(at) ? undefined : at,
	} satisfies BranchLine;
}

function leafLine(lines: BranchLine[], branchMove: ChildBranchMove | undefined, byId: Map<string, number>) {
	const last = lines.findLastIndex((line) => line.id !== undefined);

	if (last < 0) return undefined;
	const lastAt = lines[last].at;

	if (!branchMove || (lastAt !== undefined && lastAt > branchMove.at)) return last;

	return branchMove.leafId === null ? undefined : byId.get(branchMove.leafId);
}

export function activeBranch(lines: BranchLine[], branchMove: ChildBranchMove | undefined) {
	const byId = new Map<string, number>();

	for (const [line, { id }] of lines.entries()) if (id !== undefined) byId.set(id, line);
	const leafFirst = new Set<number>();

	for (let line = leafLine(lines, branchMove, byId); line !== undefined && !leafFirst.has(line);) {
		leafFirst.add(line);
		const parentId = lines[line].parentId;
		line = parentId === undefined ? undefined : byId.get(parentId);
	}

	return leafFirst;
}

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

		if (isPlainObject(value)) parsed.entries.push(value);
		else parsed.malformed += 1;
	}

	return parsed satisfies ParsedLines;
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

	const { entries, malformed, truncatedLast } = parseLines(text);
	const lines = entries.map(branchLine);
	const branch = [...activeBranch(lines, branchMove)].toReversed().map((line) => entries[line]);
	const withId = entries.filter((entry, line) => entry.type !== "session" && lines[line].id !== undefined).length;
	const notes: string[] = [];

	if (truncatedLast) notes.push("the last line is still being written; it was skipped");

	if (malformed > 0) notes.push(`${malformed} malformed lines skipped`);

	return {
		kind: "ok",
		header: entries.find((entry) => entry.type === "session"),
		branch,
		offBranch: withId - branch.length,
		notes,
	} satisfies ActiveBranchRead;
}
