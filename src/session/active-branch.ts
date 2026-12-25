import type { ChildBranchMove } from "../child-state/child-state-sidecar.ts";
import { type JsonObject, readJsonString } from "./session-json.ts";

export interface BranchLine {
	id: string | undefined;
	parentId: string | undefined;
	at: number | undefined;
}

export function branchLine(entry: JsonObject) {
	const at = Date.parse(readJsonString(entry.timestamp) ?? "");

	return {
		id: readJsonString(entry.id),
		parentId: readJsonString(entry.parentId),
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
