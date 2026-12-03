import { existsSync, statSync } from "node:fs";
import { clearAnswerWaitSidecar, readAnswerWaitSidecar } from "../session/answer-wait-sidecar.ts";
import { getSubagentProgressSidecarPath, readSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { readEntriesAfter } from "../session/session.ts";
import type { RunningSubagent } from "../types.ts";
import { childProgressAt, creditDeclaredWait, observeProgressStamp, recordProgressAt } from "./timeout-budget.ts";

// WARNING: keep this count private to the idle clock: the status widget re-reads the transcript every 80 ms, and a count shared with it made busy children hit their idle limit.
const examinedEntryCounts = new WeakMap<RunningSubagent, number>();

export function observeSessionGrowth(running: RunningSubagent, now: number, readEntries = readEntriesAfter) {
	try {
		if (!existsSync(running.sessionFile)) return false;

		const previous = examinedEntryCounts.get(running);
		const { entryCount, newEntries } = readEntries(running.sessionFile, previous ?? 0);
		examinedEntryCounts.set(running, entryCount);
		const progressAt = previous === undefined ? undefined : childProgressAt(newEntries, now);

		if (progressAt !== undefined) recordProgressAt(running, progressAt);

		return true;
	} catch {
		return false;
	}
}

function progressSidecarWrittenAt(sessionFile: string, now: number) {
	try {
		return Math.min(now, statSync(getSubagentProgressSidecarPath(sessionFile)).mtimeMs);
	} catch {
		return now;
	}
}

export function observeProgressSidecar(running: RunningSubagent, now: number) {
	try {
		const stamp = readSubagentProgressSidecar(running.sessionFile);
		observeProgressStamp(running, stamp, progressSidecarWrittenAt(running.sessionFile, now));
	} catch {}
}

export function observeAnswerWait(running: RunningSubagent, now: number) {
	try {
		const wait = readAnswerWaitSidecar(running.sessionFile);

		if (wait) creditDeclaredWait(running, wait, now);
	} catch {}
}

export function discardDeclaredWait(running: RunningSubagent) {
	try {
		clearAnswerWaitSidecar(running.sessionFile);
	} catch {}
}
