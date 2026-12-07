import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { traceSubagentLaunch } from "../launch/trace.ts";
import { readRunUsage } from "../session/run-usage.ts";
import type { RunningSubagent } from "../types.ts";

export interface ChildUsageSink {
	appendUsage?(record: Parameters<ExtensionAPI["appendUsage"]>[0]): void;
}

declare global {
	var piSubagentsRecordedRunUsageV1: Set<string> | undefined;
}

// WARNING: in memory only (ADR 0010): a restarted parent never receives an earlier process's child result again.
const recordedRuns = (globalThis.piSubagentsRecordedRunUsageV1 ??= new Set());

export function captureChildRunUsage(running: RunningSubagent) {
	running.runUsage = undefined;

	// WARNING: a verified run's record names only its first candidate's session, not the run's other candidates.
	if (running.verifiedRunId) return;
	const fromLine = running.launchEntryCount ?? 0;

	try {
		const read = readRunUsage(running.sessionFile, fromLine);

		running.runUsage = read && {
			key: `${running.sessionFile}\n${fromLine}\n${read.toLine}`,
			records: read.records,
		};
	} catch (error) {
		traceSubagentLaunch("run-usage.unreadable", { sessionFile: running.sessionFile, error: String(error) });
	}
}

export function recordChildRunUsage(sink: ChildUsageSink, running: RunningSubagent) {
	const run = running.runUsage;
	running.runUsage = undefined;

	if (!run || !sink.appendUsage || recordedRuns.has(run.key)) return;
	recordedRuns.add(run.key);
	const note = running.name || running.agent || running.id;

	try {
		for (const record of run.records) sink.appendUsage({ kind: "subagent", ...record, note });
	} catch (error) {
		// WARNING: a result that arrives after the parent session ended finds a stale runtime; its usage is lost, not its report.
		traceSubagentLaunch("run-usage.unrecorded", { sessionFile: running.sessionFile, error: String(error) });
	}
}
