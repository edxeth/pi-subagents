import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rosterChanged } from "../../src/agents/roster-change.ts";
import { routeSubagentOutcome } from "../../src/child-run/result-router.ts";
import { resetSubagentBatchStopRequest } from "../../src/child-run/coordinator-turn-stop.ts";
import {
	clearSubagentShutdownTimer,
	completedSubagentResults,
	moduleEvaluation,
	renewParentExit,
	runningSubagents,
	widgetManager,
} from "../../src/child-run/state.ts";
import { releaseSpawnWidthSlot } from "../../src/child-run/spawn-width.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { panelLines } from "./panel-lines.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";

export function resetSubagentState() {
	moduleEvaluation.polls.abort();
	moduleEvaluation.polls = new AbortController();
	renewParentExit();

	for (const agent of runningSubagents.values()) {
		clearSubagentShutdownTimer(agent);
		agent.abortController?.abort();
		releaseSpawnWidthSlot(agent);
	}

	runningSubagents.clear();
	completedSubagentResults.clear();
	resetRuntimeSlots("spawnWidth", "parentDelivery");
	resetSubagentBatchStopRequest();
	widgetManager.reset();
}

export function setRunningSubagent(running: RunningSubagent) {
	runningSubagents.set(running.id, running);
	rosterChanged();
}

export function getCompletedSubagentResult(id: string) {
	return completedSubagentResults.get(id);
}

export function renderSubagentPanel() {
	return panelLines(widgetManager);
}

export function routeDetachedCompletion(
	pi: Pick<ExtensionAPI, "sendMessage">,
	running: RunningSubagent,
	result: SubagentResult,
) {
	const routed = routeSubagentOutcome({ pi, running, result });

	if (routed.kind !== "completion") throw new Error("routeDetachedCompletion received a child ping result");

	return routed.completed;
}
