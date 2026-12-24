import { type BackgroundJob, closeJobAdmission, listJobs, reopenJobAdmission, stopAllJobs } from "./background-jobs.ts";

export function unprovenStopWarning(job: BackgroundJob) {
	return `[pi-subagents] background job ${job.id} (process group ${job.pid}) was not seen stopped at the session's end; stop it by hand if it still runs: ${job.command}`;
}

export async function stopBackgroundJobsAtSessionEnd(
	warn: (message: string) => void = console.warn,
	stop: () => Promise<BackgroundJob[]> = stopAllJobs,
) {
	for (const job of await stop()) warn(unprovenStopWarning(job));
}

export interface ForcedExitJobs {
	any: () => boolean;
	stopForExit: () => Promise<void>;
	reopen: () => void;
}

export const SESSION_JOBS: ForcedExitJobs = {
	any: () => listJobs().length > 0,
	stopForExit: () => {
		closeJobAdmission();

		return stopBackgroundJobsAtSessionEnd();
	},
	reopen: reopenJobAdmission,
};
