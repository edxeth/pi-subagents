import { closeSync, rmSync, writeFileSync } from "node:fs";
import { STOP_VERDICT_MS } from "./background-job-group.ts";
import {
	admitJob,
	armTimeLimit,
	type BackgroundJob,
	noteJobOutput,
	openJob,
	releaseJobLog,
} from "./background-jobs.ts";
import { holderPathFor, ownBirth, releaseHolder } from "./log/job-log-holders.ts";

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

// WARNING: the time limit runs here only for a job whose bash call was started without one; a moved call (prepareAdoptedJob) keeps the timeout Pi's bash enforces.
export function adoptJob(options: AdoptJobOptions) {
	let limit: ReturnType<typeof armTimeLimit> | undefined;

	const prepared = prepareAdoptedJob({
		...options,
		onEnd: (job) => {
			limit?.clear();
			options.onEnd(job);
		},
	});

	try {
		const adopted = prepared.admit();

		if (options.timeLimitMs !== undefined && adopted.job.state === "running") {
			limit = armTimeLimit(() => adopted.stop("timed-out"), options.timeLimitMs);
		}

		return adopted;
	} catch (error) {
		prepared.discard();

		throw error;
	}
}

async function endsByVerdict(ended: Promise<BackgroundJob>) {
	let giveUp: ReturnType<typeof setTimeout> | undefined;

	const deadline = new Promise<false>((resolve) => {
		giveUp = setTimeout(() => resolve(false), STOP_VERDICT_MS);
	});

	try {
		return await Promise.race([ended.then(() => true), deadline]);
	} finally {
		clearTimeout(giveUp);
	}
}

// WARNING: nothing is published before admit: a failure before it leaves no job, and discard removes the log and its holder.
export function prepareAdoptedJob(options: AdoptJobOptions) {
	const { job, fd, entry, end } = openJob({
		title: options.title,
		command: options.command,
		cwd: options.cwd,
		logPathFor: options.logPathFor,
		holder: { version: 1, starter: ownBirth() },
		startedAt: options.startedAt,
		timeLimitMs: options.timeLimitMs,
		startStop: (stopping) => {
			stopping.cleanup = endsByVerdict(stopping.ended);
			options.abort();
		},
		onEnd: options.onEnd,
	});

	const { logPath } = job;

	closeSync(fd);

	const adopted: AdoptedJob = {
		job,
		showOutput: (text) => {
			if (job.state !== "running") return;
			writeFileSync(logPath, text);

			if (text !== "") noteJobOutput(job);
		},
		settle: ({ exitCode, error, timedOut, failedWhileRunning, fullOutputPath }) => {
			if (job.state !== "running") return;
			const state = job.stopRequested ?? (timedOut ? "timed-out" : error === undefined ? "exited" : "failed");

			if (job.agentStop === "stopping") job.agentStop = "seen-stopped";
			job.exitCode = exitCode;

			if (state === "failed") {
				job.error = error;

				if (failedWhileRunning) job.failedWhileRunning = true;
			}

			if (fullOutputPath !== undefined) job.fullOutputPath = fullOutputPath;
			end(state);
			releaseJobLog(job);
		},
		stop: entry.stop,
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
