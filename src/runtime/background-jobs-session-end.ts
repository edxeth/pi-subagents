import { type BackgroundJob, closeJobAdmission, listJobs, reopenJobAdmission, stopAllJobs } from "./background-jobs.ts";

/**
 * Jobs end with the session (ADR 0007, item 8). Two paths end a session for
 * good and run this stop: the extension's real-exit shutdown
 * (`src/subagents.ts`) and a child's forced exit after a "needs input"
 * outcome (`src/tools/question-outcome.ts`), whose `process.exit` skips the
 * shutdown handlers.
 *
 * Pi-free and typebox-free: the child extension graph loads it.
 */

/** What the session's end says about a job whose process group was not seen stopped. */
export function unprovenStopWarning(job: BackgroundJob): string {
	return `[pi-subagents] background job ${job.id} (process group ${job.pid}) was not seen stopped at the session's end; stop it by hand if it still runs: ${job.command}`;
}

/**
 * The session ends for good (not a /reload): stop every running job and wait
 * for the stops, without exit messages. Pi's print mode exits the process
 * right after the shutdown handlers, so the stops are awaited here. A job
 * whose group may still have a live member after the SIGKILL is named on
 * stderr: nothing else can reach a user at that point.
 */
export async function stopBackgroundJobsAtSessionEnd(
	warn: (message: string) => void = console.warn,
	stop: () => Promise<BackgroundJob[]> = stopAllJobs,
): Promise<void> {
	for (const job of await stop()) warn(unprovenStopWarning(job));
}

/** The jobs a child's forced exit stops first (`question-outcome.ts`); a test passes its own. */
export interface ForcedExitJobs {
	/** Whether this process holds a job: a running one, or an ended one whose stop may still run. */
	any: () => boolean;
	/** Refuse new jobs, then stop every job as the session's end does. */
	stopForExit: () => Promise<void>;
	/** The exit did not come (an operator took the session over): jobs start again. */
	reopen: () => void;
}

export const SESSION_JOBS: ForcedExitJobs = {
	any: () => listJobs().length > 0,
	stopForExit: () => {
		// Closed before the stop takes its list of jobs: a model that keeps calling tools cannot add one it misses.
		closeJobAdmission();

		return stopBackgroundJobsAtSessionEnd();
	},
	reopen: reopenJobAdmission,
};
