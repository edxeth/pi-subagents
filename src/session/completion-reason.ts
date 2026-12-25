import { existsSync } from "node:fs";
import { getEntries } from "./session.ts";
import { activeBranch } from "./session-branch.ts";
import { type JsonObject, readJsonObject } from "./session-json.ts";

export const SUBAGENT_COMPLETION_ENTRY = "pi-subagent-completion";

export const SUBAGENT_CONTEXT_PRESSURE_REASON = "context-pressure";

export const SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON = "context-pressure-failure";

function isCompletionMarker(entry: JsonObject) {
	return entry.type === "custom" && entry.customType === SUBAGENT_COMPLETION_ENTRY;
}

export function endedUnderContextPressure(sessionFile: string) {
	if (!existsSync(sessionFile)) return false;

	try {
		const latest = activeBranch(getEntries(sessionFile)).findLast(isCompletionMarker);

		return readJsonObject(latest?.data).reason === SUBAGENT_CONTEXT_PRESSURE_REASON;
	} catch {
		// WARNING: a child killed while it wrote leaves a torn line; its session must stay resumable, so it counts as not under pressure.
		return false;
	}
}
