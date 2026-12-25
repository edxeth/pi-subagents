import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { RunningSubagent } from "../types.ts";
import { outstandingWork, subscribeRunning } from "../child-run/outstanding-work.ts";

interface ResumeOwnership {
	starting: Set<string>;
	seenIdentities: Map<string, string>;
	stopSeeingRunning?: () => void;
}

declare global {
	var piSubagentsResumeStartsV3: ResumeOwnership | undefined;
}

const ownership: ResumeOwnership = (globalThis.piSubagentsResumeStartsV3 ??= {
	starting: new Set(),
	seenIdentities: new Map(),
});

type SessionFileIdentity = { kind: "file"; key: string } | { kind: "absent" } | { kind: "unknown"; reason: string };

const ABSENT_PATH_CODES = new Set(["ENOENT", "ENOTDIR"]);

function observeIdentity(path: string) {
	const stats = statSync(path, { bigint: true });
	const key = `${stats.dev}:${stats.ino}`;
	ownership.seenIdentities.set(resolve(path), key);

	return key;
}

function sessionFileIdentity(path: string) {
	let identity: SessionFileIdentity;

	try {
		identity = { kind: "file", key: observeIdentity(path) };
	} catch (error) {
		const seen = ownership.seenIdentities.get(resolve(path));
		const code = error instanceof Error && "code" in error ? String(error.code) : "";

		if (seen) identity = { kind: "file", key: seen };
		else if (ABSENT_PATH_CODES.has(code)) identity = { kind: "absent" };
		else identity = { kind: "unknown", reason: error instanceof Error ? error.message : String(error) };
	}

	return identity;
}

function seeRunningSessions() {
	for (const running of outstandingWork.running.values()) {
		if (running.sessionFile && !ownership.seenIdentities.has(resolve(running.sessionFile))) {
			sessionFileIdentity(running.sessionFile);
		}
	}
}

ownership.stopSeeingRunning?.();

ownership.stopSeeingRunning = subscribeRunning(seeRunningSessions);

export type SessionMatch = { kind: "same" } | { kind: "different" } | { kind: "unknown"; reason: string };

export function matchSessionFile(requested: { path: string; key: string }, other: string) {
	const identity = sessionFileIdentity(other);
	let match: SessionMatch;

	if (resolve(requested.path) === resolve(other)) match = { kind: "same" };
	else if (identity.kind === "file") match = identity.key === requested.key ? { kind: "same" } : { kind: "different" };
	else if (identity.kind === "absent") match = { kind: "different" };
	else match = identity;

	return match;
}

export function seeRunningSession(running: Pick<RunningSubagent, "sessionFile">) {
	sessionFileIdentity(running.sessionFile);
}

export function claimResumeStart(sessionFile: string) {
	const key = observeIdentity(sessionFile);

	if (ownership.starting.has(key)) {
		throw new Error(
			`Session ${sessionFile} is already being resumed by another call, and its child is still starting. ` +
				"Wait for that resume to finish; a second child is not started.",
		);
	}

	ownership.starting.add(key);

	return {
		requested: { path: sessionFile, key },
		release: () => {
			ownership.starting.delete(key);
		},
	};
}
