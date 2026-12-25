import { existsSync } from "node:fs";
import { getEntries } from "./session.ts";
import { isJsonObject, type JsonObject, type JsonValue, readJsonObject, readJsonString } from "./session-json.ts";

export const SUBAGENT_COMPLETION_ENTRY = "pi-subagent-completion";

export const SUBAGENT_CONTEXT_PRESSURE_REASON = "context-pressure";

function isCompletionMarker(entry: JsonObject) {
	return entry.type === "custom" && entry.customType === SUBAGENT_COMPLETION_ENTRY;
}

function indexEntriesById(entries: readonly JsonValue[]) {
	const byId = new Map<string, JsonObject>();

	for (const entry of entries) {
		const id = isJsonObject(entry) ? readJsonString(entry.id) : undefined;

		if (isJsonObject(entry) && id) byId.set(id, entry);
	}

	return byId satisfies Map<string, JsonObject>;
}

function nextAncestor(current: JsonObject, byId: Map<string, JsonObject>, seen: Set<string>) {
	const id = readJsonString(current.id);

	if (id) {
		if (seen.has(id)) return undefined;
		seen.add(id);
	}

	const parentId = readJsonString(current.parentId);

	return (parentId ? byId.get(parentId) : undefined) satisfies JsonObject | undefined;
}

function activeBranchCompletionReason(entries: readonly JsonValue[]) {
	const byId = indexEntriesById(entries);
	const leaf = entries[entries.length - 1];
	let current: JsonObject | undefined = isJsonObject(leaf) ? leaf : undefined;
	const seen = new Set<string>();

	while (current) {
		if (isCompletionMarker(current)) return readJsonObject(current.data).reason satisfies JsonValue | undefined;

		current = nextAncestor(current, byId, seen);
	}

	return undefined;
}

export function endedUnderContextPressure(sessionFile: string) {
	if (!existsSync(sessionFile)) return false;

	try {
		const entries = getEntries(sessionFile);

		if (entries.length === 0) return false;

		return activeBranchCompletionReason(entries) === SUBAGENT_CONTEXT_PRESSURE_REASON;
	} catch {
		// WARNING: a child killed while it wrote leaves a torn line; its session must stay resumable, so it counts as not under pressure.
		return false;
	}
}
