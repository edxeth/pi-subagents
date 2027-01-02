import { runningSubagents } from "../child-run/state.ts";
import { steersReport } from "../child-run/outstanding-work.ts";
import { isStopping, stopRunningSubagent } from "../child-run/stop-running.ts";
import { formatElapsedSince } from "../text/elapsed-format.ts";
import type { RunningSubagent } from "../types.ts";
import { buildDetailSection, type DetailRow } from "./detail-section.ts";
import { launchPolicyReader } from "./launch-policy-sections.ts";
import type { OverlayContext, OverlayItem } from "./overlay-state.ts";
import { formatCompactCount } from "../text/count-format.ts";

function contextRatio(running: RunningSubagent) {
	return running.contextTokens && running.modelContextWindow
		? `${formatCompactCount(running.contextTokens)}/${formatCompactCount(running.modelContextWindow)}`
		: undefined;
}

function bareTokens(running: RunningSubagent) {
	return running.contextTokens && !running.modelContextWindow && !running.contextLabel
		? formatCompactCount(running.contextTokens)
		: undefined;
}

const RUNTIME_ROWS: ReadonlyArray<DetailRow<RunningSubagent>> = [
	{
		label: "elapsed",
		value: (running) => (running.startTime ? formatElapsedSince(running.startTime, Date.now()) : undefined),
	},
	{ label: "messages", value: (running) => running.messageCount?.toString() },
	{ label: "tool uses", value: (running) => running.toolUses?.toString() },
	{ label: "context", value: (running) => contextRatio(running) ?? (running.contextLabel || undefined) },
	{ label: "tokens", value: bareTokens },
	{ label: "activity", value: (running) => running.activity || undefined },
	{ label: "session", value: (running) => running.sessionFile || undefined },
	{ label: "pane", value: (running) => running.surface || undefined },
	{ label: "PID", value: (running) => running.childProcess?.pid?.toString() },
];

function buildRuntimeSection(running: RunningSubagent) {
	return buildDetailSection("Runtime", RUNTIME_ROWS, running);
}

function usageStats(running: RunningSubagent, now: number) {
	const stats: string[] = [];

	if (running.toolUses) stats.push(`${running.toolUses} tool${running.toolUses === 1 ? "" : "s"}`);
	const ratio = contextRatio(running);
	const tokens = bareTokens(running);

	if (ratio) stats.push(`${ratio} ctx`);
	else if (running.contextLabel) stats.push(running.contextLabel);
	else if (tokens) stats.push(`${tokens} tokens`);

	stats.push(formatElapsedSince(running.startTime, now));

	return stats;
}

function activityElapsed(running: RunningSubagent, now: number) {
	return running.activity === undefined || running.activityStartedAt === undefined
		? undefined
		: formatElapsedSince(running.activityStartedAt, now);
}

function stopAsks(running: RunningSubagent) {
	if (!running.honorsOperatorStop) return "confirm";

	return steersReport(running) ? "note-and-wake" : "note";
}

export function buildRunningItems(ctx: OverlayContext) {
	const now = Date.now();
	const policyOf = launchPolicyReader(ctx);
	const { ui } = ctx;

	return [...runningSubagents.values()].map((running) => {
		const { modelRef, sections } = policyOf(running);

		return {
			id: running.id,
			icon: "●",
			iconColor: "accent",
			name: running.name,
			agent: running.agent,
			modelRef: running.modelRef ?? modelRef,
			stats: usageStats(running, now),
			activity: running.activity ?? running.taskPreview ?? "starting…",
			activityElapsed: activityElapsed(running, now),
			detailSections: [...sections, buildRuntimeSection(running)],
			action: {
				kind: "kill",
				asks: stopAsks(running),
				kill: async (reason) => {
					// WARNING: checked at the keypress: the form holds the run it was opened for, and a run that ended can leave its process id to another program.
					if (runningSubagents.get(running.id) !== running || isStopping(running)) {
						ui.notify(`${running.name} already ended or is stopping.`, "info");

						return;
					}

					await stopRunningSubagent(running, reason);
					ui.notify(`Stopped ${running.name}`, "info");
				},
			},
		} satisfies OverlayItem;
	});
}
