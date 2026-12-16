import { formatElapsed, formatElapsedSince } from "../../runtime/elapsed-format.ts";
import type { ListedJob } from "./jobs-tree.ts";

const MS_PER_SECOND = 1000;

// WARNING: ECMAScript dates reach 8.64e15 ms either side of 1970; a state file can hold any number.
const DATE_LIMIT_MS = 8.64e15;

export function isoTime(at: number) {
	return Number.isFinite(at) && Math.abs(at) <= DATE_LIMIT_MS ? new Date(at).toISOString() : "an unknown time";
}

function took(job: ListedJob, now: number) {
	return job.endedAt === undefined
		? formatElapsedSince(job.startedAt, now)
		: formatElapsed((job.endedAt - job.startedAt) / MS_PER_SECOND);
}

function runningFor(job: ListedJob, now: number) {
	const ran = took(job, now);

	return job.timeLimitMs === undefined ? ran : `${ran} of ${formatElapsed(job.timeLimitMs / MS_PER_SECOND)}`;
}

export function ageText(at: number, now: number) {
	const seconds = Math.max(0, (now - at) / MS_PER_SECOND);

	return seconds < 1 ? "just now" : `${formatElapsed(seconds).split(" ")[0]} ago`;
}

export function jobStateLine(job: ListedJob, now: number) {
	const after = `after ${took(job, now)}`;

	switch (job.state) {
		case "running":
			return `running ${runningFor(job, now)}`;
		case "stopped":
			return job.stoppedByOperator ? `stopped by you ${after}` : `stopped ${after}`;
		case "timed-out":
			return `timed out ${after}`;
		case "failed":
			return `failed: ${job.error ?? "unknown error"}`;
		default:
			return job.exitCode === null || job.exitCode === undefined
				? `ended by ${job.signal ?? "a signal"} ${after}`
				: `exited ${job.exitCode} ${after}`;
	}
}

export function jobTime(job: ListedJob, now: number) {
	return job.state === "running" ? runningFor(job, now) : ageText(job.endedAt ?? job.startedAt, now);
}
