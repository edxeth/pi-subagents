import { type BusySpan, followBusySpan } from "../panel/busy-span.ts";
import { outstandingWork, subscribeRunning } from "./outstanding-work.ts";

interface AgentsBusySpan extends BusySpan {
	stopFollowing?: () => void;
}

declare global {
	// WARNING: bump the V<n> suffix of a globalThis slot whenever its stored structure changes; /reload adopts the old value.
	var piSubagentsAgentsBusySpanV1: AgentsBusySpan | undefined;
}

// WARNING: finished subagents leave the running map, so the span follows each change of the map, not only the widget's draws: an idle moment between two draws still starts it over.
export const agentsBusySpan: AgentsBusySpan = (globalThis.piSubagentsAgentsBusySpanV1 ??= { since: undefined });

function followRunningAgents() {
	followBusySpan(
		agentsBusySpan,
		[...outstandingWork.running.values()].map((agent) => agent.startTime),
	);
}

agentsBusySpan.stopFollowing?.();

agentsBusySpan.stopFollowing = subscribeRunning(followRunningAgents);

followRunningAgents();
