import { JOB_STOP_ESCALATION_MS } from "../background-job-group.ts";
import type { BackgroundJob, OperatorCleanup } from "../background-jobs.ts";
import { formatBinaryBytes, LOG_SIZE_LIMIT_BYTES } from "../log/background-job-log.ts";
import { formatElapsed, formatElapsedSince } from "../../text/elapsed-format.ts";
import { multilinePlain } from "../../text/jobs-plain-text.ts";

const MS_PER_SECOND = 1000;

export const DEFAULT_TAIL_LINES = 20;

const UNKNOWN_JOB_LIST_MAX = 20;

export const KILL_AFTER = `SIGKILL after ${JOB_STOP_ESCALATION_MS / MS_PER_SECOND} s`;

export const KILL_AFTER_SHOWN = `SIGKILL after ${formatElapsed(JOB_STOP_ESCALATION_MS / MS_PER_SECOND)}`;

export function named(job: BackgroundJob) {
	return job.title === undefined ? job.id : `${job.id} (${job.title})`;
}

export function pidList(pids: number[]) {
	return `${pids.length === 1 ? "pid" : "pids"} ${pids.join(", ")}`;
}

export function processCount(count: number) {
	return `${count} ${count === 1 ? "process" : "processes"}`;
}

export function logCutText(job: BackgroundJob) {
	if (job.logCuts === 0) return undefined;

	return `cut ${job.logCuts === 1 ? "once" : `${job.logCuts} times`} at ${formatBinaryBytes(LOG_SIZE_LIMIT_BYTES)}`;
}

function elapsed(job: BackgroundJob) {
	return job.endedAt === undefined
		? formatElapsedSince(job.startedAt, Date.now())
		: formatElapsed((job.endedAt - job.startedAt) / MS_PER_SECOND);
}

export function stateText(job: BackgroundJob) {
	if (job.state === "running") {
		const limit =
			job.timeLimitMs === undefined ? "" : ` of its ${formatElapsed(job.timeLimitMs / MS_PER_SECOND)} limit`;

		return `running for ${elapsed(job)}${limit}`;
	}

	if (job.state === "exited") {
		const how = job.exitCode === null ? `ended by ${job.signal}` : `exited ${job.exitCode}`;

		return `${how} after ${elapsed(job)}`;
	}

	if (job.state === "stopped")
		return `${job.operatorStop ? "was stopped by the operator" : "stopped"} after ${elapsed(job)}`;

	if (job.state === "timed-out") {
		const limit = job.timeLimitMs === undefined ? (job.endedAt ?? job.startedAt) - job.startedAt : job.timeLimitMs;

		return `timed out at its ${formatElapsed(limit / MS_PER_SECOND)} limit`;
	}

	if (job.failedWhileRunning) return `failed after ${elapsed(job)}: ${job.error}`;

	return `failed to start: ${job.error}`;
}

export function listJobText(job: BackgroundJob) {
	return `${named(job)} ${stateText(job)}: ${job.command}`;
}

export function unknownJobText(id: string, jobs: BackgroundJob[]) {
	const sorted = jobs.toSorted((a, b) => {
		if (a.state === "running" && b.state !== "running") return -1;

		if (a.state !== "running" && b.state === "running") return 1;

		return (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt);
	});

	const shown = sorted.slice(0, UNKNOWN_JOB_LIST_MAX);

	const list = shown.length === 0 ? "No job was started in this session." : shown.map(listJobText).join("\n");

	const omitted = sorted.length - shown.length;

	return `No job ${id} in this session.\n${list}${omitted ? `\n${omitted} more ${omitted === 1 ? "job" : "jobs"} omitted.` : ""}`;
}

export function leftoversText(job: BackgroundJob) {
	if (job.leftovers === undefined) return "";

	if (job.leftovers.kind === "unconfirmed") {
		return ` Its group (pgid ${job.pid}) still exists; ps could not confirm whether processes remain.`;
	}

	const count = job.leftovers.members.length;
	const one = count === 1;
	const advice = job.operatorStop === undefined ? `; stopping this job ends ${one ? "it" : "them"}` : "";

	return (
		` ${processCount(count)} it started still ${one ? "runs" : "run"} in its group ` +
		`(${pidList(job.leftovers.members.map((member) => member.pid))})${advice}.`
	);
}

// WARNING: README (/jobs overlay) quotes the note and closes it with a period, so it never runs into the fixed sentence.
export function operatorText(job: BackgroundJob) {
	const stop = job.operatorStop;

	if (stop === undefined) return "";
	const what = job.state === "stopped" ? "" : " The operator asked to stop it as it ended.";
	const note = stop.note === undefined ? "" : ` Operator's note: "${multilinePlain(stop.note)}".`;

	return `${what}${note} Do not restart it unless asked.`;
}

export function cleanupText(job: BackgroundJob, cleanup: OperatorCleanup) {
	const asked = `Background job ${named(job)}: the operator asked to stop the ${processCount(cleanup.pids.length)} it left running (${pidList(cleanup.pids)})`;

	if (cleanup.outcome === "signaled") return `${asked}: SIGTERM sent, ${KILL_AFTER}.`;

	if (cleanup.outcome === "unconfirmed")
		return `${asked}; ps could not confirm what its group holds, so nothing was signaled.`;

	return `${asked}; they had already ended.`;
}
