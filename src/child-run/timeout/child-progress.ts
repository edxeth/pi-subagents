import { closeSync, fstatSync, openSync } from "node:fs";
import {
	clearAnswerWaitSidecar,
	clearEndedAnswerWaitSidecar,
	type DeclaredAnswerWait,
	readAnswerWaitSidecar,
	readEndedAnswerWaitSidecar,
} from "../../messaging/questions/answer-wait-sidecar.ts";
import { progressStampTime, readSubagentProgressSidecar } from "../../session/progress-sidecar.ts";
import { isJsonObject, type JsonValue, readJsonObject, readJsonString } from "../../session/session-json.ts";
import { readEntriesAfter } from "../../session/session.ts";
import type { RunningSubagent } from "../../types.ts";

// WARNING: date a stamp by the child's own clock (same host as the parent), never by the file's mtime: a file server's clock can lag the host's.
function stampedProgressAt(stamp: string, now: number) {
	return Math.min(progressStampTime(stamp) ?? now, now);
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

function isChildProducedEntry(entry: JsonValue) {
	if (!isJsonObject(entry) || entry.type !== "message") return false;
	const role = readJsonObject(entry.message).role;

	return role === "assistant" || role === "toolResult";
}

function entryTime(entry: JsonValue) {
	const text = isJsonObject(entry) ? readJsonString(entry.timestamp) : undefined;
	const stamp = text === undefined ? Number.NaN : Date.parse(text);

	return Number.isFinite(stamp) ? stamp : undefined;
}

export function childProgressAt(entries: readonly JsonValue[], now: number) {
	let latest: number | undefined;

	for (const entry of entries) {
		if (!isChildProducedEntry(entry)) continue;
		const at = entryTime(entry);

		if (at === undefined) return now;
		latest = Math.max(latest ?? at, at);
	}

	return latest === undefined ? undefined : Math.min(latest, now);
}

export function recordProgressAt(running: RunningSubagent, at: number) {
	running.lastProgressAt = Math.max(running.lastProgressAt ?? running.startTime, at);
}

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

			if (previous?.version === version) return;

			const { entryCount, newEntries } = readEntries(running.sessionFile, previous?.entryCount ?? 0, fd);
			const progressAt = previous === undefined ? undefined : childProgressAt(newEntries, now);

			if (progressAt !== undefined) recordProgressAt(running, progressAt);
			examined.set(running, { entryCount, version });
		} finally {
			closeSync(fd);
		}
	} catch {
		// WARNING: a child creates its transcript after its start and appends to it while it runs: a missing file or a half-written line is no progress yet, and a throw in the poll crashes the parent.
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

export function observeChildProgress(running: RunningSubagent, now: number) {
	if (!running.timeoutBudget?.idleTimeoutSeconds) return;
	observeSessionGrowth(running, now);
	observeProgressSidecar(running, now);
	observeAnswerWait(running, now);
}

export function discardDeclaredWait(running: RunningSubagent) {
	try {
		clearAnswerWaitSidecar(running.sessionFile);
		clearEndedAnswerWaitSidecar(running.sessionFile);
	} catch {}
}
