import { readFileSync, rmSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { hasErrorCode } from "../error-code.ts";
import { traceSubagentLaunch } from "../trace.ts";
import { billedUsage, newRunUsageFile, sumPiCountedUsage } from "../session/run-usage.ts";
import { isJsonObject, parseJson } from "../session/session-json.ts";
import type { RunningSubagent } from "../types.ts";
import { isVerifiedRun } from "./outstanding-work.ts";

export interface ChildUsageSink {
	appendUsage?(record: Parameters<ExtensionAPI["appendUsage"]>[0]): void;
}

function readReport(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (hasErrorCode(error, "ENOENT")) return undefined;
		throw error;
	}
}

export function openRunUsageGeneration(running: RunningSubagent) {
	// WARNING: a verified run's record names only its first candidate's session, not the run's other candidates.
	if (isVerifiedRun(running)) return "";
	const file = newRunUsageFile(running.sessionFile);
	(running.runUsageFiles ??= []).push(file);

	return file;
}

function takeReport(running: RunningSubagent, path: string) {
	try {
		const text = readReport(path);

		if (text === undefined) return;
		rmSync(path, { force: true });
		const report = parseJson(text);
		const records = isJsonObject(report) && Array.isArray(report.records) ? report.records : undefined;

		if (!records) throw new Error(`malformed run usage report ${JSON.stringify(text.slice(0, 200))}`);
		const entries = records.filter(isJsonObject).map((record) => Object.assign(record, { type: "usage" }));
		running.runUsage = sumPiCountedUsage(entries, running.runUsage);
	} catch (error) {
		traceSubagentLaunch("run-usage.unreadable", { sessionFile: running.sessionFile, path, error: String(error) });
	}
}

// WARNING: once, when the watch ends: each file holds its process's whole run so far, and an old process can still write.
export function collectChildRunUsage(running: RunningSubagent) {
	const files = running.runUsageFiles ?? [];
	running.runUsageFiles = [];

	for (const path of files) takeReport(running, path);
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
