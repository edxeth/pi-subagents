import { traceSubagentLaunch } from "../launch/trace.ts";
import { isSubagentChildEnvironment } from "./orchestrator-policy.ts";

/**
 * When the sweep of orphaned hosted terminals runs (`src/mux/herdr-core-cleanup.ts`): after a top-level session that
 * runs in a herdr-core terminal has started, and whenever Pi starts a hosted background child. A child session never
 * sweeps at its start; its own hosted launches sweep.
 */

/** The cleanup module loads only here, so the startup import graph does not grow. */
async function runHostedTerminalSweep(): Promise<void> {
	try {
		const { sweepOrphanedHostedTerminals } = await import("../mux/herdr-core-cleanup.ts");

		await sweepOrphanedHostedTerminals();
	} catch (error) {
		traceSubagentLaunch("herdr-core.sweep-failed", { error: error instanceof Error ? error.message : String(error) });
	}
}

export function sweepHostedTerminalsInBackground(): void {
	void runHostedTerminalSweep();
}

/** After the session start's event loop turn, off the startup path. */
export function scheduleHostedTerminalSweep(env: Readonly<Record<string, string | undefined>> = process.env): void {
	if (isSubagentChildEnvironment(env) || !env.HC_TERMINAL_ID?.trim()) return;

	setTimeout(sweepHostedTerminalsInBackground, 0);
}
