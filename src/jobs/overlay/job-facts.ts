import { formatElapsed } from "../../text/elapsed-format.ts";
import { endText, runningTime } from "../log/child-jobs-view.ts";
import type { ListedJob } from "./jobs-tree.ts";

const MS_PER_SECOND = 1000;

// WARNING: ECMAScript dates reach 8.64e15 ms either side of 1970; a state file can hold any number.
const DATE_LIMIT_MS = 8.64e15;

export function isoTime(at: number) {
	return Number.isFinite(at) && Math.abs(at) <= DATE_LIMIT_MS ? new Date(at).toISOString() : "an unknown time";
}

export function ageText(at: number, now: number) {
	const seconds = Math.max(0, (now - at) / MS_PER_SECOND);

	return seconds < 1 ? "just now" : `${formatElapsed(seconds).split(" ")[0]} ago`;
}

export function jobStateLine(job: ListedJob, now: number) {
	if (job.state === "running") return `running ${runningTime(job, now)}`;

	if (job.state === "failed") return `failed: ${job.error ?? "unknown error"}`;

	if (job.state === "stopped" && job.stoppedByOperator) {
		return `stopped by you after ${formatElapsed(((job.endedAt ?? now) - job.startedAt) / MS_PER_SECOND)}`;
	}

	return endText(job);
}

export function jobTime(job: ListedJob, now: number) {
	return job.state === "running" ? runningTime(job, now) : ageText(job.endedAt ?? job.startedAt, now);
}
