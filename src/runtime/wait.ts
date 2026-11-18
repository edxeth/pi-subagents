import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";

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
	parentExitSignal: AbortSignal;
}

export { waitForSubagentResult } from "./wait-result.ts";
