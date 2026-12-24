import type { DeclaredAnswerWait } from "../../messaging/questions/answer-wait-sidecar.ts";
import type {
	RunningSubagent,
	SubagentResult,
	SubagentResultMessageDetails,
	SubagentTimeoutBudget,
	SubagentTimeoutKind,
} from "../../types.ts";

export const TIMEOUT_KILL_ESCALATION_MS = 5000;

export const TIMEOUT_KILL_CONFIRM_MS = 1000;

export interface ExpiredTimeoutBudget {
	kind: SubagentTimeoutKind;
	seconds: number;
}

export interface DueTimeoutWrapUp extends ExpiredTimeoutBudget {
	threshold: number;
}

export function findExpiredTimeoutBudget(
	budget: SubagentTimeoutBudget,
	startedAt: number,
	lastProgressAt: number,
	now: number,
) {
	if (budget.timeoutSeconds && now - startedAt >= budget.timeoutSeconds * 1000) {
		return { kind: "timeout", seconds: budget.timeoutSeconds } satisfies ExpiredTimeoutBudget;
	}

	if (budget.idleTimeoutSeconds && now - lastProgressAt >= budget.idleTimeoutSeconds * 1000) {
		return { kind: "idle-timeout", seconds: budget.idleTimeoutSeconds } satisfies ExpiredTimeoutBudget;
	}

	return null;
}

export function findDueTimeoutWrapUp(
	budget: SubagentTimeoutBudget,
	threshold: number,
	startedAt: number,
	lastProgressAt: number,
	now: number,
) {
	if (budget.timeoutSeconds && now - startedAt >= (budget.timeoutSeconds * 1000 * threshold) / 100) {
		return { kind: "timeout", seconds: budget.timeoutSeconds, threshold } satisfies DueTimeoutWrapUp;
	}

	if (budget.idleTimeoutSeconds && now - lastProgressAt >= (budget.idleTimeoutSeconds * 1000 * threshold) / 100) {
		return { kind: "idle-timeout", seconds: budget.idleTimeoutSeconds, threshold } satisfies DueTimeoutWrapUp;
	}

	return null;
}

// WARNING: date a stamp by the child's own clock (same host as the parent), never by the file's mtime: a file server's clock can lag the host's.
function progressStampTime(stamp: string, now: number) {
	const match = /^\d+:\d+:(\d+)$/.exec(stamp.trim());
	const at = match ? Number(match[1]) : Number.NaN;

	return Number.isSafeInteger(at) ? Math.min(at, now) : now;
}

export function observeProgressStamp(running: RunningSubagent, stamp: string | undefined, now: number) {
	const previous = running.progressStamp;
	running.progressStamp = stamp ?? "";

	if (previous === undefined) return;

	if (stamp !== undefined && stamp !== previous) recordProgressAt(running, progressStampTime(stamp, now));
}

export function creditDeclaredWait(running: RunningSubagent, wait: DeclaredAnswerWait, now: number) {
	if (wait.runStartedAt !== running.startTime) return;
	const creditedTo = Math.min(now, wait.deadlineAt);

	if (creditedTo > (running.lastProgressAt ?? running.startTime)) running.lastProgressAt = creditedTo;
}

export function checkSubagentTimeout(running: RunningSubagent, now: number) {
	if (!running.timeoutBudget || running.timeoutExpiry) return null;

	const hard = spentHardTimeout(running, now);

	if (hard) return hard;

	const idleDeadline = idleWrapUpDeadline(running);

	if (idleDeadline !== undefined) {
		return now >= idleDeadline.deadlineAt
			? ({ kind: "idle-timeout", seconds: idleDeadline.seconds } satisfies ExpiredTimeoutBudget)
			: null;
	}

	return findExpiredTimeoutBudget(
		running.timeoutBudget,
		running.startTime,
		running.lastProgressAt ?? running.startTime,
		now,
	);
}

function spentHardTimeout(running: RunningSubagent, now: number) {
	const seconds = running.timeoutBudget?.timeoutSeconds;

	return seconds !== undefined && now - running.startTime >= seconds * 1000
		? ({ kind: "timeout", seconds } satisfies ExpiredTimeoutBudget)
		: undefined;
}

function idleWrapUpDeadline(running: RunningSubagent) {
	const wrapUp = running.timeoutWrapUp;

	if (wrapUp?.kind !== "idle-timeout" || running.timeoutWrapUpDeadlineAt === undefined) return undefined;

	return { seconds: wrapUp.seconds, deadlineAt: running.timeoutWrapUpDeadlineAt };
}

export function checkSubagentTimeoutWrapUp(running: RunningSubagent, now: number) {
	if (!running.timeoutBudget || !running.timeoutWarnThreshold || running.timeoutWrapUp) return null;

	return findDueTimeoutWrapUp(
		running.timeoutBudget,
		running.timeoutWarnThreshold,
		running.startTime,
		running.lastProgressAt ?? running.startTime,
		now,
	);
}

export function getSubagentHardDeadlineAt(running: RunningSubagent) {
	if (!running.timeoutBudget) return undefined;
	const deadlines: number[] = [];

	if (running.timeoutBudget.timeoutSeconds) {
		deadlines.push(running.startTime + running.timeoutBudget.timeoutSeconds * 1000);
	}

	const idleDeadline = idleHardDeadline(running);

	if (idleDeadline !== undefined) deadlines.push(idleDeadline);

	return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

function idleHardDeadline(running: RunningSubagent) {
	const seconds = running.timeoutBudget?.idleTimeoutSeconds;

	if (!seconds) return undefined;

	return running.timeoutWrapUp?.kind === "idle-timeout" && running.timeoutWrapUpDeadlineAt !== undefined
		? running.timeoutWrapUpDeadlineAt
		: (running.lastProgressAt ?? running.startTime) + seconds * 1000;
}

export function getSubagentNextDeadlineAt(running: RunningSubagent) {
	if (!running.timeoutBudget || running.timeoutExpiry) return undefined;
	const deadlines: number[] = [];
	const hardDeadline = getSubagentHardDeadlineAt(running);

	if (hardDeadline !== undefined) deadlines.push(hardDeadline);

	if (running.timeoutWarnThreshold && !running.timeoutWrapUp) {
		pushWarnDeadlines(deadlines, running);
	}

	return deadlines.length > 0 ? Math.min(...deadlines) : undefined;
}

function pushWarnDeadlines(deadlines: number[], running: RunningSubagent) {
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

export function formatTimeoutSeconds(seconds: number) {
	if (seconds >= 3600 && seconds % 3600 === 0) return `${seconds / 3600}h`;

	if (seconds >= 60 && seconds % 60 === 0) return `${seconds / 60}m`;

	return `${seconds}s`;
}

export function getUnconfirmedStopDetails(result: Pick<SubagentResult, "timeoutKillFailed">) {
	const details: Pick<SubagentResultMessageDetails, "timeoutKillFailed"> = result.timeoutKillFailed
		? { timeoutKillFailed: true }
		: {};

	return details;
}

export function getTimeoutResultDetails(
	result: Pick<SubagentResult, "timedOut" | "timedOutAfter" | "timeoutBlocksResume" | "timeoutKillFailed">,
) {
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

export function formatUnconfirmedStopWarning(result: Pick<SubagentResult, "timedOut" | "timeoutKillFailed">) {
	if (!result.timeoutKillFailed || result.timedOut) return "";

	return (
		"\n\nWarning: the system could not confirm that this sub-agent's processes stopped. " +
		"Some can still be running. Check them and stop them before you trust this result."
	);
}

export function formatUnconfirmedResumeCaution(result: Pick<SubagentResult, "timeoutKillFailed">) {
	return result.timeoutKillFailed
		? " Resume this session only after you have confirmed those old processes stopped."
		: "";
}

export function formatTimeoutWrapUpOutcome(
	result: Pick<SubagentResult, "name" | "elapsed" | "summary"> & {
		timeoutWrapUp: NonNullable<SubagentResult["timeoutWrapUp"]>;
	},
	formatElapsed: (elapsed: number) => string,
) {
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

export function formatTimeoutOutcome(
	result: TimeoutNoticeInput,
	hasOutput: boolean,
	formatElapsed: (elapsed: number) => string,
) {
	const budget = result.timedOutAfter !== undefined ? formatTimeoutSeconds(result.timedOutAfter) : "its";

	const headline =
		result.timedOut === "idle-timeout"
			? `Sub-agent "${result.name}" stopped producing output, so the system stopped it ` +
				`after ${formatElapsed(result.elapsed)}. Its agent file sets a limit of ${budget} without output; messages you sent it do not count as its output.`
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

	const killWarning = result.timeoutKillFailed
		? "\n\nWarning: the system could not confirm that this sub-agent stopped. " +
			"Its pane can still be running. Check it and close it before you trust this result."
		: "";

	return `${headline} A limit stop is not a failure.\n\n${body}\n\n${guidance}${killWarning}`;
}

import { isJsonObject, type JsonValue, readJsonObject, readJsonString } from "../../session/session-json.ts";

function isChildProducedEntry(entry: JsonValue) {
	if (!isJsonObject(entry) || entry.type !== "message") return false;
	const role = readJsonObject(entry.message).role;

	return role === "assistant" || role === "toolResult";
}

function entryTime(entry: JsonValue) {
	const text = isJsonObject(entry) ? readJsonString(entry.timestamp) : undefined;
	const stamp = text === undefined ? Number.NaN : Date.parse(text);

	return Number.isFinite(stamp) ? stamp : undefined;
}

export function childProgressAt(entries: readonly JsonValue[], now: number) {
	let latest: number | undefined;

	for (const entry of entries) {
		if (!isChildProducedEntry(entry)) continue;
		const at = entryTime(entry);

		if (at === undefined) return now;
		latest = Math.max(latest ?? at, at);
	}

	return latest === undefined ? undefined : Math.min(latest, now);
}

export function recordProgressAt(running: RunningSubagent, at: number) {
	running.lastProgressAt = Math.max(running.lastProgressAt ?? running.startTime, at);
}
