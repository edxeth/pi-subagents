import { existsSync, rmSync, writeFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * The run-open marker (issue 17; ticket 15 introduced it for the durable turn's hold): a watched child keeps
 * `<session file>.durable-wait` while its run is open, from `agent_start` until `agent_settled`, so its caller's
 * watcher does not take the child's last assistant text for a finished answer and reap it
 * (`createTerminalSummaryReaper` in `src/runtime/background-watch.ts`). A run stays open across every turn Pi starts
 * inside it: a steer Pi drains after a turn ended (a child's report, a letter, a job's exit report) continues the run
 * with no `agent_end`, and retries, compactions and the durable turn's hold for the child's own children
 * (`src/runtime/durable-turn.ts`) come before its settle. So the reaper acts only on a settled run whose process did
 * not exit, such as one a leaked handle keeps alive.
 *
 * The file keeps the name ticket 15 gave it: a caller that loaded an earlier pi-subagents looks for that name, so it
 * spares a child that runs this one too. The child removes the file when its run settles, when its session shuts
 * down, and when its session starts (a file a killed process left); its watcher sees that process exit anyway.
 *
 * Typebox-free: the child extension graph installs it.
 */
function runOpenMarkerPath(sessionFile: string): string {
	return `${sessionFile}.durable-wait`;
}

/** Whether the child of this session file has an open run right now. */
export function hasRunOpenMarker(sessionFile: string): boolean {
	return existsSync(runOpenMarkerPath(sessionFile));
}

/** Mark the run of the child of this session file open. */
export function writeRunOpenMarker(sessionFile: string): void {
	writeFileSync(runOpenMarkerPath(sessionFile), String(process.pid));
}

/** Remove the mark of the child of this session file, if there is one. */
export function clearRunOpenMarker(sessionFile: string): void {
	rmSync(runOpenMarkerPath(sessionFile), { force: true });
}

/** Mark the runs of this watched child (`PI_SUBAGENT_SESSION`) open while they run; a top-level session has no watcher. */
export function installRunOpenMarker(pi: Pick<ExtensionAPI, "on">, env: NodeJS.ProcessEnv = process.env): void {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile) return;

	pi.on("session_start", () => clearRunOpenMarker(sessionFile));
	pi.on("agent_start", () => writeRunOpenMarker(sessionFile));
	pi.on("agent_settled", () => clearRunOpenMarker(sessionFile));
	pi.on("session_shutdown", () => clearRunOpenMarker(sessionFile));
}
