import type { ChildJob, ChildStateRead, ChildStateSnapshot } from "../../child-state/child-state-sidecar.ts";
import type { DisplayJob } from "../../observe/subagent-status-display.ts";
import type { DisplayState } from "../../text/preview-rows.ts";
import { subagentStatusCall } from "../../text/subagent-call-text.ts";
import { escapeControl } from "../../text/document-pages.ts";
import { formatElapsed, formatElapsedSince as age } from "../../text/elapsed-format.ts";

const COMMAND_CHARS = 100;

const ERROR_CHARS = 200;

const SUMMARY_OUTPUT_LINES = 5;

function oneLine(text: string, chars: number) {
	const line = escapeControl(text.replace(/\s+/g, " ").trim());

	return line.length > chars ? `${line.slice(0, chars - 1)}…` : line;
}

export function runningJobs(state: ChildStateSnapshot) {
	return (state.jobs ?? []).filter((job) => job.state === "running");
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

			return `${failed}: ${oneLine(job.error ?? "unknown error", reason === "whole" ? Infinity : ERROR_CHARS)}`;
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

const ICONS: Record<DisplayState, string> = { running: "⏵", ok: "✓", error: "✗", none: "·" };

const CUT_LINE = "… (earlier output cut)";

function outputLines(job: ChildJob) {
	if (job.state !== "running" || job.output === undefined) return undefined;
	const lines = job.output.replace(/\n$/, "").split("\n").map(escapeControl);

	if (job.outputCut && lines.length > 1) lines[0] = CUT_LINE;

	return lines.length === 1 && lines[0] === "" ? undefined : lines;
}

function jobName(job: ChildJob) {
	return job.title === undefined ? job.id : `${job.id} (${escapeControl(job.title)}):`;
}

export function jobSummaryLines(state: ChildStateSnapshot, now: number, current: boolean) {
	const jobs = state.jobs ?? [];

	if (jobs.length === 0) return [];
	const live = runningJobs(state).length;

	const header = current
		? `background jobs (${live} running, ${jobs.length - live} finished):`
		: "background jobs (last known):";

	return [
		header,
		...jobs.flatMap((job) =>
			[
				`${ICONS[jobState(job)]} job ${jobName(job)} ${oneLine(job.command, COMMAND_CHARS)} · ${jobNote(job, now)}`,
			].concat((outputLines(job) ?? []).slice(-SUMMARY_OUTPUT_LINES).map((line) => `  | ${line}`)),
		),
	];
}

export function jobSearchHint(who: string, read: ChildStateRead, search: string | undefined) {
	const jobs = read.kind === "ok" ? read.state.jobs : undefined;
	const job = jobs?.find((candidate) => candidate.state === "running") ?? jobs?.[0];

	if (search === undefined || !jobs || !job) return [];
	const call = subagentStatusCall({ who, open: job.id, search });

	return [
		`this searched its session only, not the logs of its background jobs (${jobs.map((one) => one.id).join(", ")}); to search a job's log: ${call}`,
	];
}

export function runningJobsText(state: ChildStateSnapshot) {
	const live = runningJobs(state).length;

	return live > 0 ? `${live} job${live === 1 ? "" : "s"} running` : undefined;
}

export function jobDisplayRows(state: ChildStateSnapshot, now: number, live: boolean) {
	const jobs = state.jobs ?? [];

	if (jobs.length === 0) return undefined;

	return jobs.map((job) => {
		const row: DisplayJob = {
			id: job.id,
			state: !live && job.state === "running" ? "none" : jobState(job),
			call: { tool: "job", code: job.command, language: "bash" },
			note: live || job.state !== "running" ? jobNote(job, now) : `last known: ${jobNote(job, now)}`,
			output: outputLines(job),
		};

		if (job.title !== undefined) row.title = job.title;

		return row;
	});
}
