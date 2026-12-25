import type { ForcedExitJobs } from "../messaging/questions/forced-exit.ts";
import { closeBashMoves } from "../child-state/foreground-bash-calls.ts";
import { JOB_STOP_ESCALATION_MS } from "./background-job-group.ts";
import { type BackgroundJob, closeJobAdmission, listJobs, reopenJobAdmission, stopAllJobs } from "./background-jobs.ts";

function unprovenStopWarning(job: BackgroundJob) {
	return `[pi-subagents] background job ${job.id} (process group ${job.pid}) was not seen stopped at the session's end; stop it by hand if it still runs: ${job.command}`;
}

async function stopAndWarn() {
	for (const job of await stopAllJobs()) console.warn(unprovenStopWarning(job));
}

// WARNING: the moves close in the same step as the stop starts: a bash call moved later would be a job that nobody stops.
export function stopBackgroundJobsAtSessionEnd() {
	closeBashMoves();

	return stopAndWarn();
}

const STOP_CONFIRMATION_MARGIN_MS = 3000;

export const JOB_STOP_BACKSTOP_MS = JOB_STOP_ESCALATION_MS + STOP_CONFIRMATION_MARGIN_MS;

export const SESSION_JOBS: ForcedExitJobs = {
	any: () => listJobs().length > 0,
	stopForExit: () => {
		closeJobAdmission();

		return stopAndWarn();
	},
	reopen: reopenJobAdmission,
	stopBackstopMs: JOB_STOP_BACKSTOP_MS,
};
