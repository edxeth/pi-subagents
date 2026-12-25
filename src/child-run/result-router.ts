import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildUsageSink, recordChildRunUsage } from "./child-run-usage.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";
import {
	reportCompletedRun,
	reportSteeredPing,
	SUBAGENT_PING_MESSAGE_TYPE,
	SUBAGENT_RESULT_MESSAGE_TYPE,
} from "./outcome-report.ts";
import { steersReport } from "./outstanding-work.ts";
import {
	buildCompletedSubagentResult,
	cacheCompletedSubagentResult,
	clearSubagentShutdownTimer,
	removeRunningSubagent,
} from "./state.ts";

type ParentMessageSink = Pick<ExtensionAPI, "sendMessage">;

interface RouteSubagentOutcomeOptions {
	pi: ParentMessageSink & ChildUsageSink;
	running: RunningSubagent;
	result: SubagentResult;
}

type RoutedSubagentOutcome =
	| { kind: "completion"; completed: CompletedSubagentResult }
	| { kind: "ping"; delivered: boolean };

export function routeSubagentOutcome({ pi, running, result }: RouteSubagentOutcomeOptions) {
	const steers = steersReport(running);
	const { ping } = result;
	clearSubagentShutdownTimer(running);
	recordChildRunUsage(pi, running);

	if (ping) {
		removeRunningSubagent(running);

		if (steers) {
			const { text, details } = reportSteeredPing(running, { ...result, ping });
			sendSteerReport(pi, { customType: SUBAGENT_PING_MESSAGE_TYPE, content: text, display: true, details });
		}

		return { kind: "ping", delivered: steers } satisfies RoutedSubagentOutcome;
	}

	const completed =
		steers || running.resultOwner
			? cacheCompletedSubagentResult(running, result)
			: buildCompletedSubagentResult(running, result);

	removeRunningSubagent(running);

	if (steers) deliverCompletedSubagentResult(pi, completed);

	return { kind: "completion", completed } satisfies RoutedSubagentOutcome;
}

export function deliverCompletedSubagentResult(pi: ParentMessageSink, completed: CompletedSubagentResult) {
	if (completed.deliveryState !== "detached" || completed.deliveredTo) return;

	completed.deliveredTo = "steer";
	const { text, details } = reportCompletedRun(completed, completed.exitCode === 0 ? "completed" : "failed");

	sendSteerReport(pi, {
		customType: SUBAGENT_RESULT_MESSAGE_TYPE,
		content: text,
		display: true,
		details: { ...details, task: completed.task },
	});
}

function sendSteerReport(pi: ParentMessageSink, message: Parameters<ParentMessageSink["sendMessage"]>[0]) {
	pi.sendMessage(message, { triggerTurn: true, deliverAs: "steer" });
}

export function steerOutcomeWhenDone(
	pi: ParentMessageSink & ChildUsageSink,
	running: RunningSubagent,
	watchPromise: Promise<SubagentResult>,
) {
	watchPromise
		.then((result) => routeSubagentOutcome({ pi, running, result }))
		.catch((err) => {
			const message = err instanceof Error ? err.message : undefined;

			removeRunningSubagent(running);
			sendSteerReport(pi, {
				customType: SUBAGENT_RESULT_MESSAGE_TYPE,
				content: `Sub-agent "${running.name}" error: ${message ?? String(err)}`,
				display: true,
				details: {
					id: running.id,
					name: running.name,
					task: running.task,
					deliveryState: running.deliveryState,
					parentClosePolicy: running.parentClosePolicy,
					error: message,
				},
			});
		});
}
