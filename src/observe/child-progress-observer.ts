import { closeSync, fstatSync, openSync } from "node:fs";
import {
	clearAnswerWaitSidecar,
	clearEndedAnswerWaitSidecar,
	readAnswerWaitSidecar,
	readEndedAnswerWaitSidecar,
} from "../messaging/questions/answer-wait-sidecar.ts";
import { readSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { readEntriesAfter } from "../session/session.ts";
import type { RunningSubagent } from "../types.ts";
import {
	childProgressAt,
	creditDeclaredWait,
	observeProgressStamp,
	recordProgressAt,
} from "../child-run/timeout/timeout-budget.ts";

// WARNING: sharing the widget's cursor with the idle clock can let a redraw consume progress and time out a busy child.
const examined = new WeakMap<RunningSubagent, { entryCount: number; version: string }>();

function transcriptVersion(fd: number) {
	const { dev, ino, size, mtimeNs, ctimeNs } = fstatSync(fd, { bigint: true });

	return `${dev}:${ino}:${size}:${mtimeNs}:${ctimeNs}`;
}

export function observeSessionGrowth(running: RunningSubagent, now: number, readEntries = readEntriesAfter) {
	try {
		const fd = openSync(running.sessionFile, "r");

		try {
			const previous = examined.get(running);
			// WARNING: caching a post-read version can hide an append that landed after the last byte we read.
			const version = transcriptVersion(fd);

			if (previous?.version === version) return true;

			const { entryCount, newEntries } = readEntries(running.sessionFile, previous?.entryCount ?? 0, fd);
			const progressAt = previous === undefined ? undefined : childProgressAt(newEntries, now);

			if (progressAt !== undefined) recordProgressAt(running, progressAt);
			examined.set(running, { entryCount, version });

			return true;
		} finally {
			closeSync(fd);
		}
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
