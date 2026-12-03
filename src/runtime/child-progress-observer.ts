import { existsSync } from "node:fs";
import {
	clearAnswerWaitSidecar,
	clearEndedAnswerWaitSidecar,
	readAnswerWaitSidecar,
	readEndedAnswerWaitSidecar,
} from "../session/answer-wait-sidecar.ts";
import { readSubagentProgressSidecar } from "../session/progress-sidecar.ts";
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

export function observeProgressSidecar(running: RunningSubagent, now: number) {
	try {
		observeProgressStamp(running, readSubagentProgressSidecar(running.sessionFile), now);
	} catch {}
}

export function observeAnswerWait(running: RunningSubagent, now: number) {
	try {
		const wait = readAnswerWaitSidecar(running.sessionFile);

		if (wait) creditDeclaredWait(running, wait, now);
	} catch {}

	try {
		const ended = readEndedAnswerWaitSidecar(running.sessionFile);

		if (ended) creditDeclaredWait(running, ended, Math.min(now, ended.endedAt));
	} catch {}
}

export function discardDeclaredWait(running: RunningSubagent) {
	try {
		clearAnswerWaitSidecar(running.sessionFile);
		clearEndedAnswerWaitSidecar(running.sessionFile);
	} catch {}
}
