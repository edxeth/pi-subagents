import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";

/**
 * Result of looking a subagent up by id or name among completed and running
 * children: exactly one of a diagnostic error, a cached completed result, or a
 * live running subagent. The unused members are declared as `undefined` so a
 * caller can read any member and narrow on the one it needs.
 */
export type TrackedSubagentMatch =
	| { error: string; id?: undefined; cached?: undefined; running?: undefined }
	| { id: string; cached: CompletedSubagentResult; running?: undefined; error?: undefined }
	| { id: string; running: RunningSubagent; cached?: undefined; error?: undefined };

export interface WaitRuntime {
	runningSubagents: Map<string, RunningSubagent>;
	completedSubagentResults: Map<string, CompletedSubagentResult>;
	findTrackedSubagent(query: string): TrackedSubagentMatch;
	cacheCompletedSubagentResult(running: RunningSubagent, result: SubagentResult): CompletedSubagentResult;
	updateWidget(): void;
	deliverCompletedSubagentResultViaSteer(
		pi: Pick<ExtensionAPI, "sendMessage">,
		cached: CompletedSubagentResult,
	): CompletedSubagentResult;
	stopRunningSubagent(running: RunningSubagent): Promise<void>;
	closeSurface(surface: string): void;
	/**
	 * Aborted when the parent session ends (its exit work, before the parent-close policy applies). A wait then
	 * returns without stopping the child: the policy decides whether it keeps running.
	 */
	parentExitSignal: AbortSignal;
}

export { waitForSubagentResult } from "./wait-result.ts";
