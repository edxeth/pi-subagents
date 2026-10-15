import type {
	RunningSubagent,
	SubagentResult,
	SubagentResultMessageDetails,
	SubagentTimeoutBudget,
	SubagentTimeoutKind,
} from "../types.ts";

/** Grace between the SIGTERM that starts a timeout kill and the SIGKILL. */
export const TIMEOUT_KILL_ESCALATION_MS = 5000;

/** How long after the SIGKILL the runtime waits to see the process group go quiet. */
export const TIMEOUT_KILL_CONFIRM_MS = 1000;

export interface ExpiredTimeoutBudget {
	kind: SubagentTimeoutKind;
	/** The configured budget, in seconds, that expired. */
	seconds: number;
}

export interface DueTimeoutWrapUp extends ExpiredTimeoutBudget {
	/** Percentage of the hard budget at which work is interrupted for reporting. */
	threshold: number;
}

/**
 * Which budget, if any, is spent. The wall-clock budget is checked first, so a
 * child that exhausts both in the same tick is reported against the one that
 * bounds its whole run rather than its last quiet stretch.
 */
export function findExpiredTimeoutBudget(
	budget: SubagentTimeoutBudget,
	startedAt: number,
	lastProgressAt: number,
	now: number,
): ExpiredTimeoutBudget | null {
	if (budget.timeoutSeconds && now - startedAt >= budget.timeoutSeconds * 1000) {
		return { kind: "timeout", seconds: budget.timeoutSeconds };
	}

	if (budget.idleTimeoutSeconds && now - lastProgressAt >= budget.idleTimeoutSeconds * 1000) {
		return { kind: "idle-timeout", seconds: budget.idleTimeoutSeconds };
	}

	return null;
}

/**
 * Which soft deadline, if any, is due. The same ordering as the hard limits is
 * deliberate: when both clocks cross together, the wall clock explains the
 * run-wide bound better than the last quiet stretch.
 */
export function findDueTimeoutWrapUp(
	budget: SubagentTimeoutBudget,
	threshold: number,
	startedAt: number,
	lastProgressAt: number,
	now: number,
): DueTimeoutWrapUp | null {
	if (budget.timeoutSeconds && now - startedAt >= (budget.timeoutSeconds * 1000 * threshold) / 100) {
		return { kind: "timeout", seconds: budget.timeoutSeconds, threshold };
	}

	if (budget.idleTimeoutSeconds && now - lastProgressAt >= (budget.idleTimeoutSeconds * 1000 * threshold) / 100) {
		return { kind: "idle-timeout", seconds: budget.idleTimeoutSeconds, threshold };
	}

	return null;
}

/**
 * Record the child's session size and, when the child itself produced
 * something, treat that as progress.
 *
 * Growth is the only progress signal the parent can read for both background
 * and interactive children, and it deliberately does not exempt an in-flight
 * tool call: a child parked in a blocking tool is exactly what the idle budget
 * exists to catch.
 *
 * This owns `running.bytes` so the comparison can never read a value a caller
 * already overwrote. The first observation only takes a baseline: the file
 * already holds the launch header, and counting that as progress would hand
 * every child a free interval before its idle clock starts.
 *
 * `producedOutput` is what separates the child's own work from traffic the
 * runtime wrote into its session.
 */
export function observeSubagentProgress(
	running: RunningSubagent,
	bytes: number,
	now: number,
	producedOutput = true,
): void {
	const previous = running.bytes;
	running.bytes = bytes;

	if (previous === undefined) return;

	if (bytes > previous && producedOutput) running.lastProgressAt = now;
}

/**
 * Fold the child's nested-tool progress stamp into the idle clock.
 *
 * A tool that runs other tools, such as codemode, writes no transcript entry
 * until its script returns, so the session file stays silent while the script
 * completes calls. The child records each completed nested call in a sidecar;
 * a changed stamp is the child's own progress. A nested call that never
 * completes changes nothing, so a hung script still spends the idle budget.
 * The first observation only takes a baseline, as for the session size: a
 * stamp left by an earlier run of a resumed session is not new work.
 */
export function observeNestedToolProgress(running: RunningSubagent, stamp: string | undefined, now: number): void {
	const previous = running.nestedToolProgress;
	running.nestedToolProgress = stamp ?? "";

	if (previous === undefined) return;

	if (stamp !== undefined && stamp !== previous) running.lastProgressAt = now;
}

/**
 * The expired budget for a child that is not already being killed. Returns
 * null once a kill is underway so a slow-dying child is never re-reported.
 */
export function checkSubagentTimeout(running: RunningSubagent, now: number): ExpiredTimeoutBudget | null {
	if (!running.timeoutBudget || running.timeoutExpiry) return null;

	const hard = spentHardTimeout(running, now);

	if (hard) return hard;

	const idleDeadline = idleWrapUpDeadline(running);

	if (idleDeadline !== undefined) {
		return now >= idleDeadline.deadlineAt ? { kind: "idle-timeout", seconds: idleDeadline.seconds } : null;
	}

	return findExpiredTimeoutBudget(
		running.timeoutBudget,
		running.startTime,
		running.lastProgressAt ?? running.startTime,
		now,
	);
}

/** The spent wall-clock budget, if the fixed timeout already elapsed. */
function spentHardTimeout(running: RunningSubagent, now: number): ExpiredTimeoutBudget | undefined {
	const seconds = running.timeoutBudget?.timeoutSeconds;

	return seconds !== undefined && now - running.startTime >= seconds * 1000 ? { kind: "timeout", seconds } : undefined;
}

/** The idle wrap-up deadline, only while the run sits in an idle wrap-up that
 * pinned one. Once pinned, only this deadline matters for the hard verdict. */
function idleWrapUpDeadline(running: RunningSubagent): { seconds: number; deadlineAt: number } | undefined {
	const wrapUp = running.timeoutWrapUp;

	if (wrapUp?.kind !== "idle-timeout" || running.timeoutWrapUpDeadlineAt === undefined) return undefined;

	return { seconds: wrapUp.seconds, deadlineAt: running.timeoutWrapUpDeadlineAt };
}

/**
 * The report-only soft deadline for a child that has not already entered its
 * one allowed wrap-up phase.
 */
export function checkSubagentTimeoutWrapUp(running: RunningSubagent, now: number): DueTimeoutWrapUp | null {
	if (!running.timeoutBudget || !running.timeoutWarnThreshold || running.timeoutWrapUp) return null;

	return findDueTimeoutWrapUp(
		running.timeoutBudget,
		running.timeoutWarnThreshold,
		running.startTime,
		running.lastProgressAt ?? running.startTime,
		now,
	);
}

/** Absolute time of the first hard limit that can stop this logical run. */
export function getSubagentHardDeadlineAt(running: RunningSubagent): number | undefined {
	if (!running.timeoutBudget) return undefined;
	const deadlines: number[] = [];

	if (running.timeoutBudget.timeoutSeconds) {
		deadlines.push(running.startTime + running.timeoutBudget.timeoutSeconds * 1000);
	}

	const idleDeadline = idleHardDeadline(running);

	if (idleDeadline !== undefined) deadlines.push(idleDeadline);

	return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

/** An idle budget expires from the pinned wrap-up deadline once idle wrap-up
 * started, otherwise from the last observed child progress. */
function idleHardDeadline(running: RunningSubagent): number | undefined {
	const seconds = running.timeoutBudget?.idleTimeoutSeconds;

	if (!seconds) return undefined;

	return running.timeoutWrapUp?.kind === "idle-timeout" && running.timeoutWrapUpDeadlineAt !== undefined
		? running.timeoutWrapUpDeadlineAt
		: (running.lastProgressAt ?? running.startTime) + seconds * 1000;
}

/** Absolute time of the next soft or hard deadline the parent should inspect. */
export function getSubagentNextDeadlineAt(running: RunningSubagent): number | undefined {
	if (!running.timeoutBudget || running.timeoutExpiry) return undefined;
	const deadlines: number[] = [];
	const hardDeadline = getSubagentHardDeadlineAt(running);

	if (hardDeadline !== undefined) deadlines.push(hardDeadline);

	if (running.timeoutWarnThreshold && !running.timeoutWrapUp) {
		pushWarnDeadlines(deadlines, running);
	}

	return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

/** Soft warn thresholds fire at a percentage of each configured budget. */
function pushWarnDeadlines(deadlines: number[], running: RunningSubagent): void {
	const budget = running.timeoutBudget;

	if (!budget || !running.timeoutWarnThreshold || running.timeoutWrapUp) return;

	if (budget.timeoutSeconds) {
		deadlines.push(running.startTime + (budget.timeoutSeconds * 1000 * running.timeoutWarnThreshold) / 100);
	}

	if (budget.idleTimeoutSeconds) {
		deadlines.push(
			(running.lastProgressAt ?? running.startTime) +
				(budget.idleTimeoutSeconds * 1000 * running.timeoutWarnThreshold) / 100,
		);
	}
}

export function formatTimeoutSeconds(seconds: number): string {
	if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;

	if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;

	return `${seconds}s`;
}

/** The structured flag for a stop the runtime could not confirm. Absent, not `false`, when confirmed. */
export function getUnconfirmedStopDetails(
	result: Pick<SubagentResult, "timeoutKillFailed">,
): Pick<SubagentResultMessageDetails, "timeoutKillFailed"> {
	return result.timeoutKillFailed ? { timeoutKillFailed: true } : {};
}

/**
 * The timeout fields a parent-visible result carries, or nothing when no budget
 * was spent. Both delivery paths use this so a structured consumer sees the
 * same shape whether the result arrived by steer or by an explicit wait.
 */
export function getTimeoutResultDetails(
	result: Pick<SubagentResult, "timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed">,
): Pick<SubagentResultMessageDetails, "timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed"> {
	// An unconfirmed stop is reported even when no budget expired (an abort, a wrap-up).
	const details: Pick<
		SubagentResultMessageDetails,
		"timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed"
	> = getUnconfirmedStopDetails(result);

	if (!result.timedOut) return details;
	details.timedOut = result.timedOut;

	if (result.timedOutAfter !== undefined) details.timedOutAfter = result.timedOutAfter;

	if (result.timeoutBlocksResume) details.timeoutBlocksResume = true;

	return details;
}

/**
 * The warning for a result whose child processes may still be running while no
 * budget expired, so the timeout notice that carries the same warning is not
 * shown. Empty when the stop was confirmed.
 */
export function formatUnconfirmedStopWarning(result: Pick<SubagentResult, "timedOut" | "timeoutKillFailed">): string {
	if (!result.timeoutKillFailed || result.timedOut) return "";

	return (
		"\n\nWarning: the system could not confirm that this sub-agent's processes stopped. " +
		"Some can still be running. Check them and stop them before you trust this result."
	);
}

/**
 * A pinging child keeps its ping when its stop is unconfirmed, and the parent
 * is told how to answer it. Resuming starts a second process on the same
 * session, so the parent must first confirm the old ones stopped.
 */
export function formatUnconfirmedResumeCaution(result: Pick<SubagentResult, "timeoutKillFailed">): string {
	return result.timeoutKillFailed
		? " Resume this session only after you have confirmed those old processes stopped."
		: "";
}

export function formatTimeoutWrapUpOutcome(
	result: Pick<SubagentResult, "name" | "elapsed" | "summary"> & {
		timeoutWrapUp: NonNullable<SubagentResult["timeoutWrapUp"]>;
	},
	formatElapsed: (elapsed: number) => string,
): string {
	const limit = result.timeoutWrapUp.kind === "timeout" ? "whole-run limit" : "no-output limit";

	return (
		`Sub-agent "${result.name}" completed its time-limit wrap-up (${formatElapsed(result.elapsed)}). ` +
		`The parent interrupted its active operation at ${result.timeoutWrapUp.threshold}% of its ${limit} ` +
		`so the remaining time was reserved for this report. A short or partial report is expected; check what remains unfinished.\n\n` +
		result.summary
	);
}

export interface TimeoutNoticeInput {
	name: string;
	summary: string;
	elapsed: number;
	timedOut: SubagentTimeoutKind;
	timedOutAfter?: number;
	timeoutBlocksResume?: boolean;
	timeoutKillFailed?: boolean;
}

/**
 * What the parent reads when the runtime stopped a child on a limit.
 *
 * Without this the parent sees an ordinary non-zero exit and retries the same
 * run. The parent can also be a sub-agent that never read this project's
 * documentation, so the text says where the limit came from instead of naming
 * a field it cannot look up.
 */
export function formatTimeoutOutcome(
	result: TimeoutNoticeInput,
	hasOutput: boolean,
	formatElapsed: (elapsed: number) => string,
): string {
	const budget = result.timedOutAfter !== undefined ? formatTimeoutSeconds(result.timedOutAfter) : "its";

	const headline =
		result.timedOut === "idle-timeout"
			? `Sub-agent "${result.name}" stopped producing output, so the system stopped it ` +
				`after ${formatElapsed(result.elapsed)}. Its agent file sets a limit of ${budget} without output.`
			: `Sub-agent "${result.name}" ran out of time, so the system stopped it ` +
				`after ${formatElapsed(result.elapsed)}. Its agent file sets a limit of ${budget} for the whole run.`;

	const body = hasOutput
		? `Partial work from before it stopped. It is incomplete, so check it before you trust it:\n\n${result.summary}`
		: "It produced no output before it stopped.";

	const guidance = result.timeoutBlocksResume
		? "This agent does not allow a resume after a limit stops it. " +
			"Start a new sub-agent with a smaller task instead."
		: "A sub-agent that used its whole limit once usually does it again. " +
			"A resume gets the same limit, so it can stop at the same point. " +
			"It is usually better to finish the work yourself, or to start a new sub-agent with a smaller task.";

	// An unconfirmed kill must not read as a clean one: the operator may still
	// have a live pane burning tokens.
	const killWarning = result.timeoutKillFailed
		? "\n\nWarning: the system could not confirm that this sub-agent stopped. " +
			"Its pane can still be running. Check it and close it before you trust this result."
		: "";

	return `${headline}\n\n${body}\n\n${guidance}${killWarning}`;
}

import { isJsonObject, type JsonValue, readJsonObject } from "../session/session-json.ts";

/**
 * True when this entry is the child producing something.
 *
 * Steers the runtime sends *to* the child are user-role entries, and the idle
 * warning is one of them. Counting those as progress would let the warning
 * reset the very budget it is warning about, handing the child a fresh full
 * budget while its message claims only 20% remains.
 */
function isChildProducedEntry(entry: JsonValue): boolean {
	if (!isJsonObject(entry) || entry.type !== "message") return false;
	const role = readJsonObject(entry.message).role;

	return role === "assistant" || role === "toolResult";
}

/** Whether any of these new session entries counts as child progress. */
export function hasChildProgress(entries: readonly JsonValue[]): boolean {
	return entries.some(isChildProducedEntry);
}
