import { closeSync, rmSync, writeFileSync } from "node:fs";
import { loadProcessTools, STOP_ESCALATION_MS } from "./background-job-group.ts";
import {
	admitJob,
	type BackgroundJob,
	createLog,
	type JobEntry,
	noteJobOutput,
	notify,
	startingHolder,
} from "./background-jobs.ts";
import { holderPathFor, releaseHolder } from "./log/job-log-holders.ts";

const ABORT_GRACE_MS = STOP_ESCALATION_MS + 500;

export interface AdoptedOutcome {
	exitCode?: number | null;
	error?: string;
	timedOut?: boolean;
	failedWhileRunning?: boolean;
	fullOutputPath?: string;
}

export interface AdoptedJob {
	job: BackgroundJob;
	showOutput: (text: string) => void;
	settle: (outcome: AdoptedOutcome) => void;
	stop: (state: "stopped" | "timed-out") => void;
}

export interface AdoptJobOptions {
	title?: string;
	command: string;
	cwd: string;
	logPathFor: (id: string) => string;
	timeLimitMs?: number;
	startedAt?: number;
	abort: () => void;
	onEnd: (job: BackgroundJob) => void;
}

interface PreparedAdoption {
	job: BackgroundJob;
	seed: (text: string) => void;
	admit: (transfer?: (adopted: AdoptedJob) => void) => AdoptedJob;
	discard: () => void;
}

export function adoptJob(options: AdoptJobOptions) {
	const prepared = prepareAdoptedJob(options);

	try {
		return prepared.admit();
	} catch (error) {
		prepared.discard();

		throw error;
	}
}

// WARNING: nothing is published before admit: a failure before it leaves no job, and discard removes the log and its holder.
export function prepareAdoptedJob(options: AdoptJobOptions) {
	const { id, logPath, fd } = createLog(options.logPathFor, startingHolder(undefined, false));

	closeSync(fd);

	const job: BackgroundJob = {
		id,
		command: options.command,
		cwd: options.cwd,
		logPath,
		startedAt: options.startedAt ?? Date.now(),
		state: "running",
		logCuts: 0,
	};

	if (options.title !== undefined) job.title = options.title;

	if (options.timeLimitMs !== undefined) job.timeLimitMs = options.timeLimitMs;

	let settleEnded!: (job: BackgroundJob) => void;

	const ended = new Promise<BackgroundJob>((resolve) => {
		settleEnded = resolve;
	});

	let chosenEnd: "stopped" | "timed-out" | undefined;

	const entry: JobEntry = {
		job,
		ended,
		stop: (state, by) => {
			if (job.state !== "running" || chosenEnd) return;
			chosenEnd = state;
			job.stopRequested = state;

			if (by?.by === "operator") job.operatorStop = by;

			if (by?.by === "agent") job.agentStop = "stopping";
			entry.cleanup = Promise.race([
				ended.then(() => true),
				new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ABORT_GRACE_MS)),
			]);
			options.abort();
			notify();
		},
		shellExited: false,
		stopAfterScan: false,
		stopWatch: () => {},
		processTools: loadProcessTools,
		honorsOperatorStop: true,
		honorsAgentStop: true,
		forgetRecord: () => {},
	};

	const adopted: AdoptedJob = {
		job,
		showOutput: (text) => {
			if (job.state !== "running") return;
			writeFileSync(logPath, text);

			if (text !== "") noteJobOutput(job);
		},
		settle: ({ exitCode, error, timedOut, failedWhileRunning, fullOutputPath }) => {
			if (job.state !== "running") return;
			job.state = chosenEnd ?? (timedOut ? "timed-out" : error === undefined ? "exited" : "failed");

			if (job.agentStop === "stopping") job.agentStop = "seen-stopped";
			job.exitCode = exitCode;

			if (error !== undefined && job.state === "failed") job.error = error;

			if (failedWhileRunning && job.state === "failed") job.failedWhileRunning = true;

			if (fullOutputPath !== undefined) job.fullOutputPath = fullOutputPath;
			job.endedAt = Date.now();

			try {
				options.onEnd(job);
			} catch (reportError) {
				console.error(
					`[pi-subagents] the end of background job ${id} could not be reported: ${reportError instanceof Error ? reportError.message : String(reportError)}`,
				);
			}

			settleEnded(job);

			try {
				releaseHolder(holderPathFor(logPath));
			} catch (holderError) {
				job.recordError = `the log's holder could not be removed, so its log is kept until removed by hand: ${holderError instanceof Error ? holderError.message : String(holderError)}`;
			}

			notify();
		},
		stop: (state) => entry.stop(state),
	};

	return {
		job,
		seed: (text) => writeFileSync(logPath, text),
		admit: (transfer?: (adopted: AdoptedJob) => void) => {
			admitJob(entry, () => transfer?.(adopted));

			return adopted;
		},
		discard: () => {
			rmSync(logPath, { force: true });
			releaseHolder(holderPathFor(logPath));
		},
	} satisfies PreparedAdoption;
}
