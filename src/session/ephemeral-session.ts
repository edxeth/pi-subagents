import { rmSync } from "node:fs";
import { parentProcessGone } from "../child/parent-process.ts";
import type { BackgroundChildProcess } from "../types.ts";
import { inboxPathForSession, removeInbox } from "../messaging/inbox.ts";
import { removeRunUsageFiles } from "./run-usage.ts";

declare global {
	var piSubagentsEphemeralSessionExitV1: Set<string> | undefined;
}

const PI_SUBAGENT_NO_SESSION = "PI_SUBAGENT_NO_SESSION";

export function noSessionEnv(noSession: boolean | undefined) {
	return { [PI_SUBAGENT_NO_SESSION]: noSession ? "1" : "" };
}

export function removeEphemeralSession(sessionFile: string) {
	// WARNING: never throw here: callers run in a watcher's finally or in a process exit handler.
	try {
		removeInbox(inboxPathForSession(sessionFile));
		rmSync(sessionFile, { force: true });
		removeRunUsageFiles(sessionFile);
	} catch {}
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

export function installEphemeralSessionExit(
	env: NodeJS.ProcessEnv = process.env,
	onExit: (listener: () => void) => void = (listener) => process.once("exit", listener),
) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (env[PI_SUBAGENT_NO_SESSION] !== "1" || !sessionFile) return;
	const installed = (globalThis.piSubagentsEphemeralSessionExitV1 ??= new Set());

	if (installed.has(sessionFile)) return;
	installed.add(sessionFile);
	onExit(() => {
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
