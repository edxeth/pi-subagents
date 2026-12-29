import { reportPhaseStartsAt, signOfLifeDueAt, timeLimitAt } from "../../launch-contract/limit-instants.ts";
import type { RunningSubagent, SubagentTimeoutKind } from "../../types.ts";

const OVERDUE_LOOK_MS = 1000;

export interface ExpiredTimeoutBudget {
	kind: SubagentTimeoutKind;
	seconds: number;
	runningWork?: string;
}

export function lastSignOfLifeAt(running: RunningSubagent) {
	return running.lastProgressAt ?? running.startTime;
}

export function frozenStopInMs({ signOfLifeOverdueMs }: RunningSubagent, idleTimeoutSeconds: number) {
	return idleTimeoutSeconds * 1000 - (signOfLifeOverdueMs ?? 0);
}

export function checkSubagentTimeout(running: RunningSubagent, now: number) {
	const { timeoutSeconds, idleTimeoutSeconds } = running.timeoutBudget ?? {};

	if (running.timeoutExpiry) return null;

	if (timeoutSeconds && now >= timeLimitAt(running.startTime, timeoutSeconds)) {
		return { kind: "timeout", seconds: timeoutSeconds } satisfies ExpiredTimeoutBudget;
	}

	if (idleTimeoutSeconds && frozenStopInMs(running, idleTimeoutSeconds) <= 0) {
		return { kind: "idle-timeout", seconds: idleTimeoutSeconds } satisfies ExpiredTimeoutBudget;
	}

	return null;
}

export function reportPhaseDue(running: RunningSubagent, now: number) {
	const timeoutSeconds = running.timeoutBudget?.timeoutSeconds;

	if (!timeoutSeconds || running.reportPhaseOpen) return false;

	return now >= reportPhaseStartsAt(running.startTime, timeoutSeconds);
}

export function getSubagentNextDeadlineAt(running: RunningSubagent, now: number) {
	if (running.timeoutExpiry) return undefined;
	const { timeoutSeconds, idleTimeoutSeconds } = running.timeoutBudget ?? {};
	const instants: number[] = [];

	if (timeoutSeconds) {
		instants.push(timeLimitAt(running.startTime, timeoutSeconds));

		if (!running.reportPhaseOpen) instants.push(reportPhaseStartsAt(running.startTime, timeoutSeconds));
	}

	if (idleTimeoutSeconds) {
		// WARNING: look again every second while a sign is overdue: a pane has no poll of its own, and a late sign must call off the alert.
		instants.push(
			running.signOfLifeOverdueMs === undefined
				? signOfLifeDueAt(lastSignOfLifeAt(running), idleTimeoutSeconds)
				: now + Math.min(OVERDUE_LOOK_MS, frozenStopInMs(running, idleTimeoutSeconds)),
		);
	}

	return instants.length > 0 ? Math.min(...instants) : undefined;
}
