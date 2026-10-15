import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { clearSubagentProgressSidecar, writeSubagentProgressSidecar } from "../session/progress-sidecar.ts";
import { parseTimeoutSeconds, PI_SUBAGENT_IDLE_TIMEOUT } from "./timeout-reminders.ts";

/** Minimum gap between two stamp writes; a script can complete many calls in a second. */
const PROGRESS_WRITE_INTERVAL_MS = 1000;

/**
 * Record completed nested tool calls for the parent's idle clock.
 *
 * A tool that runs other tools (codemode, or an adapter's `exec` tool) writes
 * no transcript entry until it returns, so a script that keeps completing
 * calls would look idle to the parent, which reads only the session file. Each
 * completed nested call updates the progress sidecar instead. Only children
 * with an idle budget record anything. The stamp names this process, so a
 * restarted child never repeats the stamp an earlier process left behind.
 */
export function installNestedToolProgress(pi: ExtensionAPI, env: NodeJS.ProcessEnv = process.env): void {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || parseTimeoutSeconds(env[PI_SUBAGENT_IDLE_TIMEOUT]) === null) return;
	let completedCalls = 0;
	let lastWriteAt = Number.NEGATIVE_INFINITY;

	pi.on("tool_execution_end", (event) => {
		if (!event.parentToolCallId) return;
		completedCalls += 1;
		const now = Date.now();

		if (now - lastWriteAt < PROGRESS_WRITE_INTERVAL_MS) return;
		lastWriteAt = now;
		writeSubagentProgressSidecar(sessionFile, `${process.pid}:${completedCalls}`);
	});

	pi.on("session_shutdown", () => {
		clearSubagentProgressSidecar(sessionFile);
	});
}
