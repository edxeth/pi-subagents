import { type SubagentTimeoutVerdict, writeSubagentTimeoutSidecar } from "../session/timeout-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import type { ExpiredTimeoutBudget } from "./timeout-budget.ts";

export function writeTimeoutVerdict(running: RunningSubagent, kind: ExpiredTimeoutBudget["kind"]) {
	const verdict: SubagentTimeoutVerdict = { kind, blocksResume: running.timeoutBlocksResume === true };

	if (running.timeoutBudget) verdict.budget = running.timeoutBudget;
	writeSubagentTimeoutSidecar(running.sessionFile, verdict);
}

export function withTimeoutWrapUp(running: RunningSubagent, result: SubagentResult) {
	if (running.timeoutWrapUp) result.timeoutWrapUp = running.timeoutWrapUp;

	return result;
}
