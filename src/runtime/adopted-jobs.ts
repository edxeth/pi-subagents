import { closeSync, writeFileSync } from "node:fs";
import { loadProcessTools, STOP_ESCALATION_MS } from "./background-job-group.ts";
import { admitJob, type BackgroundJob, createLog, type JobEntry, notify } from "./background-jobs.ts";

/**
 * Jobs this process runs through another tool (ADR 0008): a background start whose bash belongs to another
 * extension (a sandbox, a remote shell) runs as that bash call, left running after background_command returned. The
 * job registry (`background-jobs.ts`) treats it like a job it spawned: status, stop, the session's end, the
 * durable turn and the exit message see it. Its process belongs to the other tool, so it has no crash record, no
 * leftover scan and no log cap here: a stop aborts the call, and the call's end settles the job.
 */

/** How long a stop waits for the aborted call to end before the session's end reports the job as not seen stopped. */
const ABORT_GRACE_MS = STOP_ESCALATION_MS + 500;

/** How the call ended: its exit code, or the error it ended with (an abort, a block, a failure). */
export interface AdoptedOutcome {
	exitCode?: number | null;
	error?: string;
}

/** The starter's side of an adopted job. */
export interface AdoptedJob {
	job: BackgroundJob;
	/** The call's latest output, as the tool reports it (its tail): it replaces the log. */
	showOutput: (text: string) => void;
	settle: (outcome: AdoptedOutcome) => void;
	stop: (state: "stopped" | "timed-out") => void;
}

export interface AdoptJobOptions {
	command: string;
	cwd: string;
	logPathFor: (id: string) => string;
	/** Aborts the call; its end then settles the job. */
	abort: () => void;
	onEnd: (job: BackgroundJob) => void;
}

export function adoptJob(options: AdoptJobOptions): AdoptedJob {
	const { id, logPath, fd } = createLog(options.logPathFor);

	closeSync(fd);

	const job: BackgroundJob = {
		id,
		command: options.command,
		cwd: options.cwd,
		logPath,
		startedAt: Date.now(),
		state: "running",
		logCuts: 0,
	};

	let settleEnded!: (job: BackgroundJob) => void;

	const ended = new Promise<BackgroundJob>((resolve) => {
		settleEnded = resolve;
	});

	let chosenEnd: "stopped" | "timed-out" | undefined;

	const entry: JobEntry = {
		job,
		ended,
		stop: (state) => {
			if (job.state !== "running" || chosenEnd) return;
			chosenEnd = state;
			// Referenced like a spawned job's stop timers, so an awaited session end completes on its own.
			entry.cleanup = Promise.race([
				ended.then(() => true),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ABORT_GRACE_MS)),
			]);
			options.abort();
		},
		shellExited: false,
		stopAfterScan: false,
		stopWatch: () => {},
		processTools: loadProcessTools,
		forgetRecord: () => {},
	};

	admitJob(entry);

	return {
		job,
		showOutput: (text) => {
			if (job.state === "running") writeFileSync(logPath, text);
		},
		settle: ({ exitCode, error }) => {
			if (job.state !== "running") return;
			job.state = chosenEnd ?? (error === undefined ? "exited" : "failed");
			job.exitCode = exitCode;

			if (error !== undefined && job.state === "failed") job.error = error;
			job.endedAt = Date.now();

			try {
				options.onEnd(job);
			} catch (reportError) {
				console.error(
					`[pi-subagents] the end of background job ${id} could not be reported: ${reportError instanceof Error ? reportError.message : String(reportError)}`,
				);
			}

			notify();
			settleEnded(job);
		},
		stop: (state) => entry.stop(state),
	};
}
