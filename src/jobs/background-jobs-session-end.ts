import type { ForcedExitJobs } from "../messaging/questions/forced-exit.ts";
import { closeBashMoves } from "../child-state/foreground-bash-calls.ts";
import { JOB_STOP_ESCALATION_MS } from "./background-job-group.ts";
import { closeJobAdmission, listJobs, reopenJobAdmission, stopAllJobs } from "./background-jobs.ts";
import { traceSubagentLaunch } from "../trace.ts";

async function stopAndTrace() {
	for (const { id, pid, logPath } of await stopAllJobs()) {
		traceSubagentLaunch("background-job.not-seen-stopped", { id, pid, logPath });
	}
}

// WARNING: the moves close in the same step as the stop starts: a bash call moved later would be a job that nobody stops.
export function stopBackgroundJobsAtSessionEnd() {
	closeBashMoves();

	return stopAndTrace();
}

const STOP_CONFIRMATION_MARGIN_MS = 3000;

export const JOB_STOP_BACKSTOP_MS = JOB_STOP_ESCALATION_MS + STOP_CONFIRMATION_MARGIN_MS;

export const SESSION_JOBS: ForcedExitJobs = {
	any: () => listJobs().length > 0,
	stopForExit: () => {
		closeJobAdmission();

		return stopAndTrace();
	},
	reopen: reopenJobAdmission,
	stopBackstopMs: JOB_STOP_BACKSTOP_MS,
};
