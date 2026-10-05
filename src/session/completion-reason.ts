import { existsSync } from "node:fs";
import { SUBAGENT_COMPLETION_ENTRY, SUBAGENT_CONTEXT_PRESSURE_REASON } from "../tools/context-reminders.ts";
import { getEntries } from "./session.ts";
import { isJsonObject, type JsonObject, type JsonValue, readJsonObject, readJsonString } from "./session-json.ts";

/** The completion-record entry type this reader recognizes. */
function isCompletionMarker(entry: JsonObject): boolean {
	return entry.type === "custom" && entry.customType === SUBAGENT_COMPLETION_ENTRY;
}

/** Every object entry that carries an id, keyed by that id. */
function indexEntriesById(entries: readonly JsonValue[]): Map<string, JsonObject> {
	const byId = new Map<string, JsonObject>();

	for (const entry of entries) {
		const id = isJsonObject(entry) ? readJsonString(entry.id) : undefined;

		if (isJsonObject(entry) && id) byId.set(id, entry);
	}

	return byId;
}

/**
 * Walk from the leaf toward the root and report the first completion marker's
 * reason, or undefined when the active branch carries no marker.
 */
/** The next entry toward the root, or undefined at the root, a cycle, or a missing parent. */
function nextAncestor(current: JsonObject, byId: Map<string, JsonObject>, seen: Set<string>): JsonObject | undefined {
	const id = readJsonString(current.id);

	if (id) {
		if (seen.has(id)) return undefined;
		seen.add(id);
	}

	const parentId = readJsonString(current.parentId);

	return parentId ? byId.get(parentId) : undefined;
}

function activeBranchCompletionReason(entries: readonly JsonValue[]): JsonValue | undefined {
	const byId = indexEntriesById(entries);
	const leaf = entries[entries.length - 1];
	let current: JsonObject | undefined = isJsonObject(leaf) ? leaf : undefined;
	const seen = new Set<string>();

	while (current) {
		if (isCompletionMarker(current)) return readJsonObject(current.data).reason;

		current = nextAncestor(current, byId, seen);
	}

	return undefined;
}

/**
 * True when the child's last completed run ended because its context-warning
 * policy told it to stop. Only a terminal wrap-up sets this, so a child that
 * merely saw an early warning and then finished normally is not reported.
 *
 * The last marker wins: a later clean completion releases a session that an
 * earlier context-pressure exit had blocked.
 */
export function endedUnderContextPressure(sessionFile: string): boolean {
	if (!existsSync(sessionFile)) return false;

	try {
		const entries = getEntries(sessionFile);

		if (entries.length === 0) return false;

		// Walk back from the active leaf. A marker on an abandoned branch
		// describes a run this session no longer descends from.
		return activeBranchCompletionReason(entries) === SUBAGENT_CONTEXT_PRESSURE_REASON;
	} catch {
		return false;
	}
}
