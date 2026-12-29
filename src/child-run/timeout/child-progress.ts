import {
	clearAnswerWaitSidecar,
	clearEndedAnswerWaitSidecar,
	type DeclaredAnswerWait,
	readAnswerWaitSidecar,
	readEndedAnswerWaitSidecar,
} from "../../messaging/questions/answer-wait-sidecar.ts";
import { progressStampTime, readSubagentProgressSidecar } from "../../session/progress-sidecar.ts";
import type { RunningSubagent } from "../../types.ts";

// WARNING: date a stamp by the child's own clock (same host as the parent), never by the file's mtime: a file server's clock can lag the host's.
function stampedProgressAt(stamp: string, now: number) {
	return Math.min(progressStampTime(stamp) ?? now, now);
}

function recordProgressAt(running: RunningSubagent, at: number) {
	running.lastProgressAt = Math.max(running.lastProgressAt ?? running.startTime, at);
}

export function observeProgressStamp(running: RunningSubagent, stamp: string | undefined, now: number) {
	const previous = running.progressStamp;
	running.progressStamp = stamp ?? "";

	if (previous === undefined) return;

	if (stamp !== undefined && stamp !== previous) recordProgressAt(running, stampedProgressAt(stamp, now));
}

export function creditDeclaredWait(running: RunningSubagent, wait: DeclaredAnswerWait, now: number) {
	if (wait.runStartedAt !== running.startTime) return;
	const creditedTo = Math.min(now, wait.deadlineAt);

	if (creditedTo > (running.lastProgressAt ?? running.startTime)) running.lastProgressAt = creditedTo;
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

export function observeChildProgress(running: RunningSubagent, now: number) {
	if (!running.timeoutBudget?.idleTimeoutSeconds) return;
	observeProgressSidecar(running, now);
	observeAnswerWait(running, now);
}

export function discardDeclaredWait(running: RunningSubagent) {
	try {
		clearAnswerWaitSidecar(running.sessionFile);
		clearEndedAnswerWaitSidecar(running.sessionFile);
	} catch {}
}
