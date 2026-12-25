import { rmSync } from "node:fs";
import { parentProcessGone } from "../messaging/tree/parent-presence.ts";
import { childOwnsSessionFile, childSessionFile } from "../launch-contract/child-launch-env.ts";
import type { BackgroundChildProcess, RunningSubagent } from "../types.ts";
import { inboxPathForSession, removeInbox } from "../messaging/inbox.ts";
import { removeRunUsageFiles } from "../session/run-usage.ts";

declare global {
	var piSubagentsEphemeralSessionExitV1: Set<string> | undefined;
}

function removeEphemeralSession(sessionFile: string) {
	// WARNING: never throw here: callers run in a watcher's finally or in a process exit handler.
	try {
		removeInbox(inboxPathForSession(sessionFile));
		rmSync(sessionFile, { force: true });
		removeRunUsageFiles(sessionFile);
	} catch {}
}

export function cleanupNoSessionSessionFile(running: Pick<RunningSubagent, "noSession" | "sessionFile">) {
	if (running.noSession) removeEphemeralSession(running.sessionFile);
}

// WARNING: only while this process lives; once it is gone, the child removes the file itself (installEphemeralSessionExit).
export function removeEphemeralSessionWhenChildEnds(sessionFile: string, child: BackgroundChildProcess | undefined) {
	if (!child) return;

	if (child.exitCode !== null || child.signalCode !== null) {
		removeEphemeralSession(sessionFile);

		return;
	}

	child.once("exit", () => removeEphemeralSession(sessionFile));
}

export function installEphemeralSessionExit(env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = childSessionFile(env);

	if (!childOwnsSessionFile(env) || !sessionFile) return;
	const installed = (globalThis.piSubagentsEphemeralSessionExitV1 ??= new Set());

	if (installed.has(sessionFile)) return;
	installed.add(sessionFile);
	process.once("exit", () => {
		let gone: boolean;

		try {
			gone = parentProcessGone(env);
		} catch {
			return;
		}

		// WARNING: a parent whose process lives still owns the file: it reads it for the result, or removes it at the child's exit.
		if (gone) removeEphemeralSession(sessionFile);
	});
}
