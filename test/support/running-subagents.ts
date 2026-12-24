import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { rosterChanged } from "../../src/agents/roster-change.ts";
import { routeDetachedSubagentCompletion } from "../../src/child-run/running-registry.ts";
import {
	clearSubagentShutdownTimer,
	completedSubagentResults,
	renewModuleReloadState,
	renewParentExit,
	resetSubagentBatchStopRequest,
	runningSubagents,
	widgetManager,
} from "../../src/child-run/state.ts";
import { releaseSpawnWidthSlot } from "../../src/launch/spawn-width.ts";
import { formatElapsed } from "../../src/text/elapsed-format.ts";
import type { RunningSubagent, SubagentResult } from "../../src/types.ts";
import { panelLines } from "./panel-lines.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";

export function resetSubagentState() {
	renewModuleReloadState();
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
	return routeDetachedSubagentCompletion(pi, running, result, formatElapsed, () => widgetManager.update());
}
