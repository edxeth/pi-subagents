import type { BackgroundJob } from "../jobs/background-jobs.ts";
import { outstandingWork, subscribeRunning } from "../child-run/outstanding-work.ts";

// WARNING: README (UI, Jobs widget): a panel header's time counts from the start of the current unbroken stretch in which at least one of its items ran, so it never drops while something runs; it starts over once nothing runs.

export interface BusySpan {
	since: number | undefined;
}

// WARNING: an item with an earlier start than the span (a resume or an adoption that keeps its first start) moves the span back; only an idle moment moves it forward.
export function followBusySpan(span: BusySpan, startTimes: readonly number[]) {
	span.since = startTimes.length === 0 ? undefined : Math.min(span.since ?? Number.POSITIVE_INFINITY, ...startTimes);

	return span.since;
}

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

// WARNING: the job registry keeps every ended job with its end time, so the jobs span is worked out from that history and needs no state; a job that ends as another starts leaves no gap.
export function jobsBusySince(jobs: readonly Pick<BackgroundJob, "state" | "startedAt" | "endedAt">[]) {
	const running = jobs.filter((job) => job.state === "running");

	if (running.length === 0) return undefined;
	let since = Math.min(...running.map((job) => job.startedAt));

	const reachesSince = (job: (typeof jobs)[number]) =>
		job.endedAt !== undefined && job.startedAt < since && job.endedAt >= since;

	for (;;) {
		const overlapping = jobs.filter(reachesSince);

		if (overlapping.length === 0) return since;

		since = Math.min(...overlapping.map((job) => job.startedAt));
	}
}
