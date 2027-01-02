import { runningSubagents } from "../../child-run/state.ts";
import { claimSpawnWidthSlot, releaseSlots, releaseSpawnWidthSlotOnCompletion } from "../../child-run/spawn-width.ts";
import type { RunningSubagent, SubagentResult, WatchedSubagent } from "../../types.ts";
import { requestVerifiedRunCancel } from "./client.ts";

type RunFacts = Omit<
	RunningSubagent,
	| "id"
	| "mode"
	| "executionState"
	| "parentClosePolicy"
	| "autoExit"
	| "noSession"
	| "verifiedRunDir"
	| "verifiedRunId"
	| "requestVerifiedRunCancel"
	| "honorsOperatorStop"
>;

export function verifiedRunChildId(runId: string) {
	return runId.slice(-8);
}

export function verifiedRunRecord(runId: string, runDir: string, facts: RunFacts) {
	const running: RunningSubagent = {
		...facts,
		id: verifiedRunChildId(runId),
		mode: "background",
		executionState: "running",
		parentClosePolicy: "continue",
		autoExit: true,
		noSession: false,
		verifiedRunDir: runDir,
		verifiedRunId: runId,
		requestVerifiedRunCancel: (operatorStop) => requestVerifiedRunCancel(runDir, operatorStop),
		honorsOperatorStop: true,
	};

	return running;
}

// WARNING: the caller reserved heldSlots; from here they belong to the run, and the end of its watch frees them.
export function trackVerifiedRun(running: RunningSubagent, watch: Promise<SubagentResult>, heldSlots: number) {
	const watched: WatchedSubagent = Object.assign(running, {
		completionPromise: releaseSpawnWidthSlotOnCompletion(
			running,
			watch.finally(() => releaseSlots(heldSlots - 1)),
		),
	});

	if (heldSlots > 0) claimSpawnWidthSlot(running);
	runningSubagents.set(running.id, running);

	return watched;
}
