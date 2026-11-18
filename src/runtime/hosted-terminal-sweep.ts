import { traceSubagentLaunch } from "../launch/trace.ts";
import { isSubagentChildEnvironment } from "./orchestrator-policy.ts";

async function runHostedTerminalSweep() {
	try {
		const { sweepOrphanedHostedTerminals } = await import("../mux/herdr-core-cleanup.ts");

		await sweepOrphanedHostedTerminals();
	} catch (error) {
		traceSubagentLaunch("herdr-core.sweep-failed", { error: error instanceof Error ? error.message : String(error) });
	}
}

export function sweepHostedTerminalsInBackground() {
	void runHostedTerminalSweep();
}

export function scheduleHostedTerminalSweep(
	env: Readonly<Record<string, string | undefined>> = process.env,
	sweep: () => void = sweepHostedTerminalsInBackground,
) {
	if (isSubagentChildEnvironment(env) || !env.HC_TERMINAL_ID?.trim()) return;

	setTimeout(sweep, 0);
}
