import { existsSync } from "node:fs";
import { readSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { readEntriesAfter } from "../session/session.ts";
import type { RunningSubagent } from "../types.ts";
import { hasChildProgress, observeProgressStamp } from "./timeout-budget.ts";

/**
 * How many transcript entries the idle clock has already examined, per child.
 * It is private to this module, not a field on `RunningSubagent`, because the
 * comparison is only honest when nothing else writes the previous value: the
 * status widget re-reads the same file every 80 ms, and when it recorded its
 * own counts on the shared record, every growth looked old by the time this
 * observer polled, so busy children hit their idle limit.
 */
const examinedEntryCounts = new WeakMap<RunningSubagent, number>();

/**
 * Fold the child's session growth into its progress clocks. Only the child's
 * own output restarts the idle clock; a prompt the runtime wrote into the
 * session is not child progress. Returns false when there is no readable
 * transcript (absent, or unparsable): supervision of the child goes on either way.
 *
 * The cursor and the entries it covers come from one read of the file, so a
 * record the child appends during an observation is examined by the next one
 * instead of being counted unseen. A failed read leaves the cursor unchanged.
 *
 * Growth deliberately does not exempt an in-flight tool call: a child parked
 * in a blocking tool is exactly what the idle budget exists to catch. The
 * first readable observation only takes a baseline: the file already holds
 * the launch header, and counting that as progress would hand every child a
 * free interval before its idle clock starts.
 */
export function observeSessionGrowth(running: RunningSubagent, now: number): boolean {
	try {
		if (!existsSync(running.sessionFile)) return false;

		const previous = examinedEntryCounts.get(running);
		const { entryCount, newEntries } = readEntriesAfter(running.sessionFile, previous ?? 0);
		examinedEntryCounts.set(running, entryCount);

		if (previous !== undefined && hasChildProgress(newEntries)) running.lastProgressAt = now;

		return true;
	} catch {
		return false;
	}
}

/**
 * Fold the child's progress-stamp sidecar into its idle clock. The sidecar is
 * the only progress signal for ephemeral `no-session` children, which have no
 * JSONL session, and for tool calls nested inside a running script.
 * An unreadable optional sidecar is not progress; supervision of the child goes on.
 */
export function observeProgressSidecar(running: RunningSubagent, now: number): void {
	try {
		observeProgressStamp(running, readSubagentProgressSidecar(running.sessionFile), now);
	} catch {}
}
