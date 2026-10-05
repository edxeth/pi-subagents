import { type SubagentTimeoutVerdict, writeSubagentTimeoutSidecar } from "../session/timeout-sidecar.ts";
import type { RunningSubagent, SubagentResult } from "../types.ts";
import type { ExpiredTimeoutBudget } from "./timeout-budget.ts";

/** Record why the child was killed so a later resume can honour the verdict. */
export function writeTimeoutVerdict(running: RunningSubagent, kind: ExpiredTimeoutBudget["kind"]): void {
	const verdict: SubagentTimeoutVerdict = { kind, blocksResume: running.timeoutBlocksResume === true };

	if (running.timeoutBudget) verdict.budget = running.timeoutBudget;
	writeSubagentTimeoutSidecar(running.sessionFile, verdict);
}

/** Attach the wrap-up the runtime started, when there was one. Mutates and returns `result`. */
export function withTimeoutWrapUp(running: RunningSubagent, result: SubagentResult): SubagentResult {
	if (running.timeoutWrapUp) result.timeoutWrapUp = running.timeoutWrapUp;

	return result;
}
