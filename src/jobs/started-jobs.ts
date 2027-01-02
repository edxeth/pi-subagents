import { type ChildProcess, spawn } from "node:child_process";
import { closeSync } from "node:fs";
import {
	groupExists,
	jobProcessTools,
	loadProcessTools,
	type ProcessToolsLoader,
	scanLeftovers,
	signalGroup,
	stopGroup,
} from "./background-job-group.ts";
import {
	admitJob,
	armTimeLimit,
	type BackgroundJob,
	noteJobOutput,
	openJob,
	type OperatorCleanup,
	releaseJobLog,
	requireOpenAdmission,
	stopLeftovers,
	type TimeLimitArmer,
} from "./background-jobs.ts";
import { guardedCommand, type JobGuard, type JobShell, toolsBeyondGuard, watchJobGuard } from "./job-guard.ts";
import { LOG_SIZE_LIMIT_BYTES, watchLogSize } from "./log/background-job-log.ts";
import { holderPathFor, type JobLogHolder, ownBirth, releaseHolder, replaceHolder } from "./log/job-log-holders.ts";

export interface JobRecordStore {
	write: (job: BackgroundJob) => string;
	remove: (path: string) => void;
}

export interface StartJobOptions {
	title?: string;
	command: string;
	shell: JobShell;
	cwd: string;
	logPathFor: (id: string) => string;
	timeLimitMs?: number;
	onEnd: (job: BackgroundJob) => void;
	onOperatorCleanup?: (job: BackgroundJob, cleanup: OperatorCleanup) => void;
	records?: JobRecordStore;
	recordsDir?: string;
	logSizeLimitBytes?: number;
	processTools?: ProcessToolsLoader;
	armTimeLimit?: TimeLimitArmer;
}

export function startJob(options: StartJobOptions) {
	requireOpenAdmission();
	const holder: JobLogHolder = { version: 1, starter: ownBirth() };

	if (options.recordsDir !== undefined) holder.recordsDir = options.recordsDir;

	const { job, fd, entry, end } = openJob({
		title: options.title,
		command: options.command,
		cwd: options.cwd,
		logPathFor: options.logPathFor,
		holder: { ...holder, groupPending: true },
		timeLimitMs: options.timeLimitMs,
		startStop: (stopping) => {
			const group = stopping.job.pid;

			if (group === undefined) return;
			signalGroup(group, "SIGTERM");
			stopping.cleanup = stopStartedGroup(group);
		},
		onEnd: options.onEnd,
	});

	const { id, logPath } = job;
	const load = options.processTools ?? loadProcessTools;
	let guard: JobGuard | undefined;
	const processTools = async () => toolsBeyondGuard(await jobProcessTools(load), await guard?.pid);
	let timeout: { clear: () => void } | undefined;
	let recordPath: string | undefined;
	let child: ChildProcess;
	const launch = guardedCommand(options.shell);

	try {
		// WARNING: keep this process handle referenced: it keeps a `pi -p` parent alive while the job runs (`durable-turn.ts`).
		child = spawn(launch.file, launch.args, {
			cwd: options.cwd,
			detached: true,
			stdio: ["ignore", fd, fd, "pipe"],
			env: launch.env,
		});
	} catch (error) {
		releaseHolder(holderPathFor(logPath));

		throw error;
	} finally {
		closeSync(fd);
	}

	const { pid } = child;

	job.pid = pid;

	if (pid !== undefined) guard = watchJobGuard(child.stdio[3]);

	let over = false;

	const forgetRecord = () => {
		over = true;
		guard?.release();
		releaseJobLog(job);

		if (recordPath === undefined) return;
		const path = recordPath;

		recordPath = undefined;

		try {
			options.records?.remove(path);
		} catch (error) {
			job.recordError = `the crash record ${path} could not be removed: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	async function stopStartedGroup(group: number) {
		const gone = await stopGroup(group, (await processTools()).inspector);

		if (gone) forgetRecord();

		return gone;
	}

	const endStopped = async (state: "stopped" | "timed-out") => {
		if (job.agentStop === "stopping" && entry.cleanup !== undefined) {
			const gone = await entry.cleanup.catch(() => false);

			job.agentStop = gone ? "seen-stopped" : "not-seen-stopped";
		}

		end(state);
	};

	const endExited = async (group: number, exitedAt: number) => {
		const leftovers = await scanLeftovers(group, await processTools());

		if (leftovers !== undefined) job.leftovers = leftovers;
		end("exited", exitedAt);

		if (leftovers === undefined) forgetRecord();

		// WARNING: a stop during the scan signaled nothing: only the scan proves whose the group is.
		if (job.stopRequested === undefined || leftovers?.kind !== "processes") return;
		const pids = leftovers.members.map((member) => member.pid);

		// WARNING: this report runs detached from the stop that asked for it: it reports its own failure, as onEnd does.
		try {
			const outcome = await stopLeftovers(id);

			if (job.operatorStop !== undefined) options.onOperatorCleanup?.(job, { outcome, pids });
		} catch (error) {
			console.error(
				`[pi-subagents] the operator's cleanup of background job ${id} could not be reported: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	child.on("error", (error) => {
		job.error = error.message;
		timeout?.clear();
		end("failed");
		forgetRecord();
	});

	if (pid !== undefined) {
		try {
			replaceHolder(holderPathFor(logPath), { ...holder, group: { pid, startedAt: job.startedAt } });
		} catch (error) {
			job.recordError = `the log's holder could not name the job, so its log is kept until removed by hand: ${error instanceof Error ? error.message : String(error)}`;
		}

		child.on("exit", (code, signal) => {
			job.exitCode = code;

			if (signal !== null) job.signal = signal;
			entry.shellExited = true;
			timeout?.clear();
			void (job.stopRequested === undefined ? endExited(pid, Date.now()) : endStopped(job.stopRequested));
		});

		entry.stopWatch = watchLogSize(logPath, {
			limitBytes: options.logSizeLimitBytes ?? LOG_SIZE_LIMIT_BYTES,
			// WARNING: the guard keeps the group in existence until it has left, a moment after the job is over.
			isWriterAlive: () => !over && groupExists(pid),
			holdsCut: () => entry.shellExited === true && job.state === "running",
			onCut: (cut) => {
				job.logCuts = cut;
			},
			onGrow: () => noteJobOutput(job),
		});
	}

	entry.shellExited = false;
	entry.processTools = processTools;
	entry.forgetRecord = forgetRecord;
	entry.guardHoldsGroup = () => guard?.holdsGroup() === true;

	if (options.timeLimitMs !== undefined) {
		timeout = (options.armTimeLimit ?? armTimeLimit)(() => entry.stop("timed-out"), options.timeLimitMs);
	}

	admitJob(entry);

	if (options.records && pid !== undefined) {
		try {
			recordPath = options.records.write(job);
		} catch (error) {
			job.recordError = `the crash record could not be written: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	return job;
}
