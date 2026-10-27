import { existsSync, rmSync, writeFileSync } from "node:fs";

/**
 * The durable-wait marker, `<session file>.durable-wait` (ticket 15): a
 * watched `pi -p` child that holds its run for its own children (the durable
 * turn, `src/runtime/durable-turn.ts`) writes it while that run is open, so
 * its caller's watcher does not take the child's last assistant text for a
 * finished answer and reap it (`createTerminalSummaryReaper` in
 * `src/runtime/background-watch.ts`). The child removes it when the run
 * settles and when the session shuts down; a marker left by a killed child is
 * removed at its next session start, and its watcher sees the process exit
 * anyway. Typebox-free and Pi-free: the child extension graph writes it.
 */
function durableWaitMarkerPath(sessionFile: string): string {
	return `${sessionFile}.durable-wait`;
}

/** Whether the child of this session file holds its run for its children right now. */
export function hasDurableWaitMarker(sessionFile: string): boolean {
	return existsSync(durableWaitMarkerPath(sessionFile));
}

export function writeDurableWaitMarker(sessionFile: string): void {
	writeFileSync(durableWaitMarkerPath(sessionFile), String(process.pid));
}

export function clearDurableWaitMarker(sessionFile: string): void {
	rmSync(durableWaitMarkerPath(sessionFile), { force: true });
}
