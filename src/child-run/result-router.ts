import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type ChildUsageSink, recordChildRunUsage } from "./child-run-usage.ts";
import type { CompletedSubagentResult, RunningSubagent, SubagentResult } from "../types.ts";
import { noteQuietStop } from "../operator-stop/quiet-stop.ts";
import {
	operatorStopText,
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
			sendSteerReport(
				pi,
				{ customType: SUBAGENT_PING_MESSAGE_TYPE, content: text, display: true, details },
				running.operatorStop?.wake,
			);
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

	sendSteerReport(
		pi,
		{
			customType: SUBAGENT_RESULT_MESSAGE_TYPE,
			content: text,
			display: true,
			details: { ...details, task: completed.task },
		},
		completed.operatorStop?.wake,
	);
}

// WARNING: wake is false only when the operator stopped the child and chose "Don't wake"; the parent still gets the message, without a turn.
function sendSteerReport(pi: ParentMessageSink, message: Parameters<ParentMessageSink["sendMessage"]>[0], wake = true) {
	if (!wake) noteQuietStop();
	pi.sendMessage(message, { triggerTurn: wake, deliverAs: "steer" });
}

export function steerOutcomeWhenDone(
	pi: ParentMessageSink & ChildUsageSink,
	running: RunningSubagent,
	watchPromise: Promise<SubagentResult>,
) {
	running.honorsOperatorStop = true;
	watchPromise
		.then((result) => routeSubagentOutcome({ pi, running, result }))
		.catch((err) => {
			const message = err instanceof Error ? err.message : undefined;

			removeRunningSubagent(running);
			const content = `Sub-agent "${running.name}" error: ${message ?? String(err)}`;

			sendSteerReport(
				pi,
				{
					customType: SUBAGENT_RESULT_MESSAGE_TYPE,
					content: content + operatorStopText(running.operatorStop, "requested"),
					display: true,
					details: {
						id: running.id,
						name: running.name,
						task: running.task,
						deliveryState: running.deliveryState,
						parentClosePolicy: running.parentClosePolicy,
						error: message,
					},
				},
				running.operatorStop?.wake,
			);
		});
}
