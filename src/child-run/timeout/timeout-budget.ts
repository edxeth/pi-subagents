import type { RunningSubagent, SubagentTimeoutKind } from "../../types.ts";

export interface ExpiredTimeoutBudget {
	kind: SubagentTimeoutKind;
	seconds: number;
}

export interface DueTimeoutWrapUp extends ExpiredTimeoutBudget {
	threshold: number;
}

interface Limit extends ExpiredTimeoutBudget {
	deadlineAt: number;
}

export function limitSpentAt(startedAt: number, seconds: number, percent: number) {
	return startedAt + (seconds * 1000 * percent) / 100;
}

export function limitStartedAt(running: RunningSubagent, kind: SubagentTimeoutKind) {
	return kind === "timeout" ? running.startTime : (running.lastProgressAt ?? running.startTime);
}

function limitsAt(running: RunningSubagent, percent: number, fixedIdleDeadlineAt?: number) {
	const { timeoutSeconds, idleTimeoutSeconds } = running.timeoutBudget ?? {};
	const limits: Limit[] = [];

	const spentAt = (kind: SubagentTimeoutKind, seconds: number) =>
		limitSpentAt(limitStartedAt(running, kind), seconds, percent);

	if (timeoutSeconds) {
		limits.push({ kind: "timeout", seconds: timeoutSeconds, deadlineAt: spentAt("timeout", timeoutSeconds) });
	}

	if (idleTimeoutSeconds) {
		limits.push({
			kind: "idle-timeout",
			seconds: idleTimeoutSeconds,
			deadlineAt: fixedIdleDeadlineAt ?? spentAt("idle-timeout", idleTimeoutSeconds),
		});
	}

	return limits;
}

function hardLimits(running: RunningSubagent) {
	// WARNING: the report a wrap-up run writes is output too; it must not extend the idle limit that caused the wrap-up.
	const fixedIdleDeadlineAt =
		running.timeoutWrapUp?.kind === "idle-timeout" ? running.timeoutWrapUpDeadlineAt : undefined;

	return limitsAt(running, 100, fixedIdleDeadlineAt);
}

function wrapUpLimits(running: RunningSubagent) {
	const threshold = running.timeoutWarnThreshold;

	return threshold && !running.timeoutWrapUp ? limitsAt(running, threshold) : [];
}

function earliest(limits: readonly Limit[]) {
	return limits.length > 0 ? Math.min(...limits.map((limit) => limit.deadlineAt)) : undefined;
}

export function checkSubagentTimeout(running: RunningSubagent, now: number) {
	if (running.timeoutExpiry) return null;
	const spent = hardLimits(running).find((limit) => now >= limit.deadlineAt);

	return spent ? ({ kind: spent.kind, seconds: spent.seconds } satisfies ExpiredTimeoutBudget) : null;
}

export function checkSubagentTimeoutWrapUp(running: RunningSubagent, now: number) {
	const due = wrapUpLimits(running).find((limit) => now >= limit.deadlineAt);

	return due && running.timeoutWarnThreshold
		? ({ kind: due.kind, seconds: due.seconds, threshold: running.timeoutWarnThreshold } satisfies DueTimeoutWrapUp)
		: null;
}

export function getSubagentHardDeadlineAt(running: RunningSubagent) {
	return earliest(hardLimits(running));
}

export function getSubagentNextDeadlineAt(running: RunningSubagent) {
	return running.timeoutExpiry ? undefined : earliest([...hardLimits(running), ...wrapUpLimits(running)]);
}

export function openWrapUpWindow(running: RunningSubagent, wrapUp: DueTimeoutWrapUp) {
	running.timeoutWrapUpDeadlineAt = limitSpentAt(limitStartedAt(running, wrapUp.kind), wrapUp.seconds, 100);
	running.timeoutWrapUp = wrapUp;
}

function wrapUpRestartPending(running: RunningSubagent) {
	return running.timeoutWrapUp !== undefined && !running.timeoutWrapUpMode && !running.timeoutExpiry;
}

export function limitStopsProcess(running: RunningSubagent) {
	return running.timeoutExpiry !== undefined || wrapUpRestartPending(running);
}

export function wrapUpRestartDue(running: RunningSubagent, parentSignal: AbortSignal, childAsked: boolean) {
	return wrapUpRestartPending(running) && !parentSignal.aborted && !childAsked;
}
