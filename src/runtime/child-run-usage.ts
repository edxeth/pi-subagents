import { readFileSync, rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { traceSubagentLaunch } from "../launch/trace.ts";
import { billedUsage, runUsagePath, sumPiCountedUsage } from "../session/run-usage.ts";
import { isJsonObject, parseJson, readJsonString } from "../session/session-json.ts";
import type { RunningSubagent } from "../types.ts";

export interface ChildUsageSink {
	appendUsage?(record: Parameters<ExtensionAPI["appendUsage"]>[0]): void;
}

declare global {
	var piSubagentsCollectedChildRunsV1: Set<string> | undefined;
}

// WARNING: in memory only (ADR 0010): a restarted parent never receives an earlier process's child result again.
const collectedRuns = (globalThis.piSubagentsCollectedChildRunsV1 ??= new Set());

function readReport(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

export function collectChildRunUsage(running: RunningSubagent) {
	// WARNING: a verified run's record names only its first candidate's session, not the run's other candidates.
	if (running.verifiedRunId) return;
	const path = runUsagePath(running.sessionFile);

	try {
		const text = readReport(path);

		if (text === undefined) return;
		rmSync(path, { force: true });
		const report = parseJson(text);
		const runId = isJsonObject(report) ? readJsonString(report.runId) : undefined;
		const records = isJsonObject(report) && Array.isArray(report.records) ? report.records : undefined;

		if (!runId || !records) throw new Error(`malformed run usage report ${JSON.stringify(text.slice(0, 200))}`);

		// WARNING: a report read twice (a delete that failed, a child that wrote again) is one run, counted once.
		if (collectedRuns.has(runId)) return;
		collectedRuns.add(runId);
		const entries = records.filter(isJsonObject).map((record) => Object.assign(record, { type: "usage" }));
		running.runUsage = sumPiCountedUsage(entries, running.runUsage);
	} catch (error) {
		traceSubagentLaunch("run-usage.unreadable", { sessionFile: running.sessionFile, error: String(error) });
	}
}

export function recordChildRunUsage(sink: ChildUsageSink, running: RunningSubagent) {
	const sums = running.runUsage;
	running.runUsage = undefined;

	if (!sums || !sink.appendUsage) return;
	const note = running.name || running.agent || running.id;

	try {
		for (const record of billedUsage(sums)) sink.appendUsage({ kind: "subagent", ...record, note });
	} catch (error) {
		// WARNING: a result that arrives after the parent session ended finds a stale runtime; its usage is lost, not its report.
		traceSubagentLaunch("run-usage.unrecorded", { sessionFile: running.sessionFile, error: String(error) });
	}
}
