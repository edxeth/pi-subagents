import type { ChildJob, ChildStateRead, ChildStateSnapshot } from "../child-state/child-state-sidecar.ts";
import type { DisplayJob } from "../jobs/command/job-row-paint.ts";
import type { JobOutput } from "../jobs/log/child-job-open.ts";
import { escapedLine, jobNote, jobState } from "../jobs/job-note.ts";
import { escapeControl } from "../text/document-pages.ts";
import type { DisplayState } from "../text/preview-rows.ts";
import { subagentStatusCall } from "../text/subagent-call-text.ts";
import type { StatusDisplay } from "./subagent-status-display.ts";

const COMMAND_CHARS = 100;

const SUMMARY_OUTPUT_LINES = 5;

export function runningJobs(state: ChildStateSnapshot) {
	return (state.jobs ?? []).filter((job) => job.state === "running");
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
				`${ICONS[jobState(job)]} job ${jobName(job)} ${escapedLine(job.command, COMMAND_CHARS)} · ${jobNote(job, now)}`,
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

export function openedJobDisplay(job: ChildJob, name: string, now: number, output: JobOutput) {
	const call = { tool: `job ${job.id}`, code: escapeControl(job.command), language: "bash" };

	return {
		kind: "open",
		name,
		title: job.title,
		step: { number: job.id, depth: 0, call, state: jobState(job), note: jobNote(job, now) },
		code: call,
		output,
	} satisfies StatusDisplay;
}
