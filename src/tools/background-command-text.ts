import type { BackgroundJob } from "../runtime/background-jobs.ts";
import { formatElapsed } from "../runtime/elapsed-format.ts";
import { named } from "./background-exit-text.ts";

const MS_PER_SECOND = 1000;

function elapsed(job: BackgroundJob) {
	return formatElapsed(((job.endedAt ?? Date.now()) - job.startedAt) / MS_PER_SECOND);
}

export function stateText(job: BackgroundJob, timeoutSeconds: number | undefined) {
	if (job.state === "running") return `running for ${elapsed(job)}`;

	if (job.state === "exited") {
		const how = job.exitCode === null ? `ended by ${job.signal}` : `exited ${job.exitCode}`;

		return `${how} after ${elapsed(job)}`;
	}

	if (job.state === "stopped")
		return `${job.operatorStop ? "was stopped by the operator" : "stopped"} after ${elapsed(job)}`;

	if (job.state === "timed-out") {
		const limit = timeoutSeconds ?? Math.round(((job.endedAt ?? job.startedAt) - job.startedAt) / MS_PER_SECOND);

		return `timed out at its ${limit} s limit`;
	}

	return `failed to start: ${job.error}`;
}

export function listJobText(job: BackgroundJob, timeoutSeconds: number | undefined) {
	return `${named(job)} ${stateText(job, timeoutSeconds)}: ${job.command}`;
}

export function unknownJobText(id: string, jobs: BackgroundJob[], timeouts: ReadonlyMap<string, number>) {
	const sorted = jobs.toSorted((a, b) => {
		if (a.state === "running" && b.state !== "running") return -1;

		if (a.state !== "running" && b.state === "running") return 1;

		return (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt);
	});

	const shown = sorted.slice(0, 20);

	const list =
		shown.length === 0
			? "No job was started in this session."
			: shown.map((job) => listJobText(job, timeouts.get(job.id))).join("\n");

	const omitted = sorted.length - shown.length;

	return `No job ${id} in this session.\n${list}${omitted ? `\n${omitted} more ${omitted === 1 ? "job" : "jobs"} omitted.` : ""}`;
}
