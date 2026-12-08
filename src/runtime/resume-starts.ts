import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { RunningSubagent } from "../types.ts";

interface ResumeOwnership {
	starting: Set<string>;
	runningIdentities: WeakMap<RunningSubagent, string>;
}

declare global {
	var piSubagentsResumeStartsV2: ResumeOwnership | undefined;
}

const ownership = (globalThis.piSubagentsResumeStartsV2 ??= { starting: new Set(), runningIdentities: new WeakMap() });

function fileIdentity(path: string) {
	const stats = statSync(path, { bigint: true });

	return `file:${stats.dev}:${stats.ino}`;
}

function lexicalIdentity(path: string) {
	return `path:${resolve(path)}`;
}

function bestKnownIdentity(path: string) {
	try {
		return fileIdentity(path);
	} catch {
		return lexicalIdentity(path);
	}
}

export function isSameSessionFile(requested: string, other: string, otherIdentity = bestKnownIdentity(other)) {
	return resolve(requested) === resolve(other) || bestKnownIdentity(requested) === otherIdentity;
}

export function rememberRunningSession(running: RunningSubagent, identity: string) {
	ownership.runningIdentities.set(running, identity);
}

export function runningSessionIdentity(running: RunningSubagent, sessionFile: string) {
	return ownership.runningIdentities.get(running) ?? bestKnownIdentity(sessionFile);
}

export function claimResumeStart(sessionFile: string) {
	const identity = fileIdentity(sessionFile);

	if (ownership.starting.has(identity)) {
		throw new Error(
			`Session ${sessionFile} is already being resumed by another call, and its child is still starting. ` +
				"Wait for that resume to finish; a second child is not started.",
		);
	}

	ownership.starting.add(identity);

	return {
		identity,
		release: () => {
			ownership.starting.delete(identity);
		},
	};
}
