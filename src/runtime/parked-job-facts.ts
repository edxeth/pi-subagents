import type { ChildJob } from "../session/child-state-sidecar.ts";
import { formatElapsedSince } from "./elapsed-format.ts";
import { declaredLimitThresholdMs, oneLine } from "./idle-alerts.ts";

const COMMAND_LINES = 3;

const OUTPUT_LINES = 5;

export type ParkedJob = Pick<
	ChildJob,
	"id" | "title" | "command" | "startedAt" | "timeLimitMs" | "output" | "outputAt"
>;

export function earliestJobDeadline(jobs: readonly Pick<ParkedJob, "startedAt" | "timeLimitMs">[]) {
	let earliest = Number.POSITIVE_INFINITY;

	for (const job of jobs) {
		if (job.timeLimitMs === undefined) return undefined;
		earliest = Math.min(earliest, job.startedAt + job.timeLimitMs);
	}

	return Number.isFinite(earliest) ? earliest : undefined;
}

// WARNING: when every running job has a time limit, the earliest job end wakes the session anyway: wait for it, as for a call's declared limit, counted from the parked count's own start.
export function parkedJobsThresholdMs(
	jobs: readonly Pick<ParkedJob, "startedAt" | "timeLimitMs">[],
	countStartMs: number,
	limitMs: number,
) {
	const deadline = earliestJobDeadline(jobs);

	if (deadline === undefined) return limitMs;

	return declaredLimitThresholdMs(limitMs, Math.max(0, deadline - countStartMs));
}

// WARNING: absent output fields prove nothing: a job can print and lose its log before anything records it.
export function parkedJobText(job: ParkedJob, now: number) {
	const title = job.title === undefined ? "" : ` (${oneLine(job.title)})`;
	const lines = job.command.split("\n").filter((line) => line.trim() !== "");

	const command = lines
		.slice(0, COMMAND_LINES)
		.map((line, index) => `  ${index === 0 ? `${job.id}${title}  ` : "    "}${oneLine(line)}`);

	if (lines.length > COMMAND_LINES) command.push(`    … ${lines.length - COMMAND_LINES} more lines`);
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

	const output = job.output
		.split("\n")
		.filter((line) => line.trim() !== "")
		.slice(-OUTPUT_LINES);

	return [...command, `  ${ran}; last output ${age}:`, ...output.map((line) => `  | ${oneLine(line)}`)];
}
