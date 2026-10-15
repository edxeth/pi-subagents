import { existsSync, statSync } from "node:fs";
import { readSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { getEntryCount, getNewEntries } from "../session/session.ts";
import type { RunningSubagent } from "../types.ts";
import { hasChildProgress, observeProgressStamp } from "./timeout-budget.ts";

/** What the idle clock last saw of a child's session file. */
interface SessionGrowthCursor {
	bytes: number;
	entries: number;
}

/**
 * The idle clock's view of each child's transcript. It is private to this
 * module, not a field on `RunningSubagent`, because the comparison is only
 * honest when nothing else writes the previous value: the status widget
 * re-reads the same file every 80 ms, and when it recorded size and entry
 * count on the shared record, every growth looked old by the time this
 * observer polled, so busy children hit their idle limit.
 */
const sessionGrowthCursors = new WeakMap<RunningSubagent, SessionGrowthCursor>();

/**
 * Fold the child's session growth into its progress clocks. Only the child's
 * own output restarts the idle clock; a prompt the runtime wrote into the
 * session is not child progress. Returns false when there is no readable
 * transcript (absent, or unparsable): supervision of the child goes on either way.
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

		const { size } = statSync(running.sessionFile);
		const previous = sessionGrowthCursors.get(running);
		const previousEntries = previous?.entries ?? 0;
		const entries = getEntryCount(running.sessionFile);

		const produced =
			entries > previousEntries ? hasChildProgress(getNewEntries(running.sessionFile, previousEntries)) : false;

		sessionGrowthCursors.set(running, { bytes: size, entries });

		if (previous && size > previous.bytes && produced) running.lastProgressAt = now;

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
