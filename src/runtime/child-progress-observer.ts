import { existsSync, statSync } from "node:fs";
import { readSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { getEntryCount, getNewEntries } from "../session/session.ts";
import type { RunningSubagent } from "../types.ts";
import { hasChildProgress, observeNestedToolProgress, observeSubagentProgress } from "./timeout-budget.ts";

/**
 * Fold the child's session growth into its progress clocks. Only the child's
 * own output restarts the idle clock; a prompt the runtime wrote into the
 * session is not child progress. Returns false when there is no readable
 * transcript (absent, or unparsable): supervision of the child goes on either way.
 */
export function observeSessionGrowth(running: RunningSubagent, now: number): boolean {
	try {
		if (!existsSync(running.sessionFile)) return false;

		const stat = statSync(running.sessionFile);
		const previousEntries = running.entries ?? 0;
		const entries = getEntryCount(running.sessionFile);

		const produced =
			entries > previousEntries ? hasChildProgress(getNewEntries(running.sessionFile, previousEntries)) : false;

		observeSubagentProgress(running, stat.size, now, produced);
		running.entries = entries;

		return true;
	} catch {
		return false;
	}
}

/**
 * Fold the child's nested-tool progress sidecar into its idle clock. The sidecar
 * also exists for ephemeral standalone children that have no JSONL session.
 * An unreadable optional sidecar is not progress; supervision of the child goes on.
 */
export function observeProgressSidecar(running: RunningSubagent, now: number): void {
	try {
		observeNestedToolProgress(running, readSubagentProgressSidecar(running.sessionFile), now);
	} catch {}
}
