import { existsSync } from "node:fs";
import { getEntries } from "./session.ts";
import { activeBranch, branchLine } from "./active-branch.ts";
import { isJsonObject, type JsonObject, readJsonObject } from "./session-json.ts";

export const SUBAGENT_COMPLETION_ENTRY = "pi-subagent-completion";

export const SUBAGENT_CONTEXT_PRESSURE_REASON = "context-pressure";

export const SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON = "context-pressure-failure";

function isCompletionMarker(entry: JsonObject) {
	return entry.type === "custom" && entry.customType === SUBAGENT_COMPLETION_ENTRY;
}

export function endedUnderContextPressure(sessionFile: string) {
	if (!existsSync(sessionFile)) return false;

	try {
		const entries = getEntries(sessionFile).filter(isJsonObject);

		// WARNING: the last entry is the leaf also when it has no id; activeBranch skips a line without one.
		const lines = entries.map((entry, index) => {
			const { id = `line ${index}`, parentId, at } = branchLine(entry);

			return { id, parentId, at };
		});

		const leafFirst = [...activeBranch(lines, undefined)].map((line) => entries[line]);
		const latest = leafFirst.find(isCompletionMarker);

		return readJsonObject(latest?.data).reason === SUBAGENT_CONTEXT_PRESSURE_REASON;
	} catch {
		// WARNING: a child killed while it wrote leaves a torn line; its session must stay resumable, so it counts as not under pressure.
		return false;
	}
}
