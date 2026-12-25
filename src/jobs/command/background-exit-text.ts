import { STOP_ESCALATION_MS } from "../background-job-group.ts";
import type { BackgroundJob, OperatorCleanup } from "../background-jobs.ts";
import { multilinePlain } from "../../text/jobs-plain-text.ts";

const MS_PER_SECOND = 1000;

export function named(job: BackgroundJob) {
	return job.title === undefined ? job.id : `${job.id} (${job.title})`;
}

export function pidList(pids: number[]) {
	return `${pids.length === 1 ? "pid" : "pids"} ${pids.join(", ")}`;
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
		` ${count} ${one ? "process" : "processes"} it started still ${one ? "runs" : "run"} in its group ` +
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

export function exitWakesAgent(job: BackgroundJob) {
	return job.operatorStop?.wake ?? job.agentStop !== "seen-stopped";
}

export function cleanupText(job: BackgroundJob, cleanup: OperatorCleanup) {
	const count = cleanup.pids.length;
	const processes = `${count} ${count === 1 ? "process" : "processes"}`;
	const asked = `Background job ${named(job)}: the operator asked to stop the ${processes} it left running (${pidList(cleanup.pids)})`;

	if (cleanup.outcome === "signaled")
		return `${asked}: SIGTERM sent, SIGKILL after ${STOP_ESCALATION_MS / MS_PER_SECOND} s.`;

	if (cleanup.outcome === "unconfirmed")
		return `${asked}; ps could not confirm what its group holds, so nothing was signaled.`;

	return `${asked}; they had already ended.`;
}
