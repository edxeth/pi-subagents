import type { ChildJob } from "../child-state/child-state-sidecar.ts";
import { cutChars } from "../text/cut-text.ts";
import { escapeControl } from "../text/document-pages.ts";
import { formatElapsed, formatElapsedSince as age } from "../text/elapsed-format.ts";
import type { DisplayState } from "../text/preview-rows.ts";

const ERROR_CHARS = 200;

export function escapedLine(text: string, chars: number) {
	return cutChars(escapeControl(text.replace(/\s+/g, " ").trim()), chars);
}

export type JobStateFacts = Pick<
	ChildJob,
	"state" | "startedAt" | "endedAt" | "exitCode" | "signal" | "error" | "outputAt"
> & { timeLimitMs?: number; failedAs?: "start" | "running" };

const MS_PER_SECOND = 1000;

// WARNING: README (exec_command): a running job with a time limit reads `running 34s of 30m 0s`; a subagent's state file records no limit.
export function runningTime(job: Pick<JobStateFacts, "startedAt" | "timeLimitMs">, now: number) {
	const ran = age(job.startedAt, now);

	return job.timeLimitMs === undefined ? ran : `${ran} of ${formatElapsed(job.timeLimitMs / MS_PER_SECOND)}`;
}

// WARNING: stored exec_command rows keep a job's note as text only: their renderers look for these pieces, so writers and readers of a note share them.
export const NOTE_CLAUSES = " · ";

export const NO_OUTPUT_YET = "no output yet";

export const FAILED_TO_START = "failed to start";

export type FailureReason = "compact" | "whole" | "none";

export function endText(job: JobStateFacts, reason: FailureReason = "compact") {
	const after = `after ${formatElapsed(((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND)}`;

	switch (job.state) {
		case "stopped":
			return `stopped ${after}`;
		case "timed-out":
			return `timed out ${after}`;
		case "failed": {
			// WARNING: a child's state file does not say whether a failed job had run (`failedAs` unset), so it reads only "failed".
			const failed =
				job.failedAs === "start" ? FAILED_TO_START : job.failedAs === "running" ? `failed ${after}` : "failed";

			if (reason === "none") return failed;

			return `${failed}: ${escapedLine(job.error ?? "unknown error", reason === "whole" ? Infinity : ERROR_CHARS)}`;
		}

		default:
			return job.exitCode !== undefined && job.exitCode !== null
				? `exited ${job.exitCode} ${after}`
				: `ended by ${job.signal ?? "a signal"} ${after}`;
	}
}

export function jobNote(job: JobStateFacts, now: number, reason: FailureReason = "compact") {
	if (job.state === "running") {
		const output = job.outputAt === undefined ? NO_OUTPUT_YET : `last output ${age(job.outputAt, now)} ago`;

		return `running ${runningTime(job, now)}${NOTE_CLAUSES}${output}`;
	}

	const ended = job.endedAt === undefined ? "" : `${NOTE_CLAUSES}ended ${age(job.endedAt, now)} ago`;

	return `${endText(job, reason)}${ended}`;
}

export function jobState(job: JobStateFacts) {
	if (job.state === "running") return "running" satisfies DisplayState;

	return (job.state === "exited" && job.exitCode === 0 ? "ok" : "error") satisfies DisplayState;
}
