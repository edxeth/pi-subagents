import type { ChildJob } from "../child-state/child-state-sidecar.ts";
import { formatElapsedSince } from "../text/elapsed-format.ts";
import { commandExcerpt, oneLine, outputExcerpt } from "./alert-excerpts.ts";

export type ParkedJob = Pick<
	ChildJob,
	"id" | "title" | "command" | "startedAt" | "timeLimitMs" | "output" | "outputAt"
>;

export function jobCount(count: number) {
	return count === 1 ? "1 background job" : `${count} background jobs`;
}

export function earliestJobDeadline(jobs: readonly Pick<ParkedJob, "startedAt" | "timeLimitMs">[]) {
	let earliest = Number.POSITIVE_INFINITY;

	for (const job of jobs) {
		if (job.timeLimitMs === undefined) return undefined;
		earliest = Math.min(earliest, job.startedAt + job.timeLimitMs);
	}

	return Number.isFinite(earliest) ? earliest : undefined;
}

// WARNING: absent output fields prove nothing: a job can print and lose its log before anything records it.
export function parkedJobText(job: ParkedJob, now: number) {
	const title = job.title === undefined ? "" : ` (${oneLine(job.title)})`;
	const command = commandExcerpt(`${job.id}${title}`, job.command);
	const ran = `running ${formatElapsedSince(job.startedAt, now)}`;

	const age = job.outputAt === undefined ? "at an unknown time" : `${formatElapsedSince(job.outputAt, now)} ago`;

	if (job.output === undefined) {
		return [
			...command,
			job.outputAt === undefined
				? `  ${ran}; no output recorded.`
				: `  ${ran}; last output ${age}; its last lines are not available.`,
		];
	}

	return [...command, `  ${ran}; last output ${age}:`, ...outputExcerpt(job.output)];
}
