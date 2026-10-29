import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { jobRecordsDir, readJobRecords } from "./background-job-records.ts";
import { listJobs } from "./background-jobs.ts";

/**
 * Retention of background job logs (ADR 0007 item 9): the logs live with
 * the session's artifacts (`<project artifacts dir>/<session id>/
 * background-command/<job id>.log`) and nothing else removes session
 * artifacts, so the sweep at every session start in a project
 * (`background-job-sweep.ts`) and the end of every job
 * (`src/tools/background-command.ts`) prune them: logs older than the age
 * bound go first, then the oldest until the project's job logs fit the size
 * bound. The log of a job that runs, in this process or recorded by another
 * (`background-job-records.ts`), is never removed, but it counts toward the
 * bound. Nothing runs while Pi is not running: the logs of a session that is
 * never followed by another in the project stay.
 *
 * A log is read by its last change time; a job's log changes while the
 * command writes, so an old job's log is one nobody wrote to for a week.
 * A log changed within the last minute (`JOB_LOG_PRUNE_GRACE_MS`) is left
 * whatever the bounds say: a job of another session may have created it
 * between its spawn and its record, or a writer may still be at it.
 *
 * Only real folders and files are read: a link at any level (a session
 * folder, the job log folder, a log) is not ours and is never followed.
 */

/** A job log older than this is removed by the next prune. */
export const JOB_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

/** The job logs of a project together stay under this size; the oldest go first. */
export const JOB_LOGS_MAX_BYTES = 256 * 1024 * 1024;

/** A log changed this recently is never pruned. */
export const JOB_LOG_PRUNE_GRACE_MS = 60 * 1000;

/** The folder of a session's job logs, as `background-command.ts` names it. */
export const JOB_LOG_FOLDER = "background-command";

const LOG_FILE = /\.log$/;

export interface PruneJobLogsOptions {
	maxAgeMs?: number;
	maxBytes?: number;
	/** The logs of running jobs: never removed. */
	keep: ReadonlySet<string>;
}

interface JobLogFile {
	path: string;
	size: number;
	mtimeMs: number;
}

/** The names of the real folders directly in `dir`; none for a folder that does not exist. */
function folderNames(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];

		throw error;
	}
}

/** The job logs of one session: plain `.log` files in its job log folder, when that is a real folder. */
function sessionJobLogs(sessionDir: string): JobLogFile[] {
	const folder = join(sessionDir, JOB_LOG_FOLDER);

	if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [];

	return readdirSync(folder).flatMap((name) => {
		if (!LOG_FILE.test(name)) return [];
		const path = join(folder, name);
		const stats = lstatSync(path, { throwIfNoEntry: false });

		return stats?.isFile() ? [{ path, size: stats.size, mtimeMs: stats.mtimeMs }] : [];
	});
}

/** Prune the job logs of a project; returns the removed logs, oldest first. */
export function pruneJobLogs(projectArtifactsDir: string, now: number, options: PruneJobLogsOptions): string[] {
	const maxAgeMs = options.maxAgeMs ?? JOB_LOG_MAX_AGE_MS;
	const maxBytes = options.maxBytes ?? JOB_LOGS_MAX_BYTES;
	const removed: string[] = [];
	const kept: JobLogFile[] = [];
	const protectedLog = (log: JobLogFile) => options.keep.has(log.path) || now - log.mtimeMs <= JOB_LOG_PRUNE_GRACE_MS;

	const logs = folderNames(projectArtifactsDir)
		.flatMap((session) => sessionJobLogs(join(projectArtifactsDir, session)))
		.toSorted((a, b) => a.mtimeMs - b.mtimeMs);

	for (const log of logs) {
		if (!protectedLog(log) && now - log.mtimeMs > maxAgeMs) {
			rmSync(log.path, { force: true });
			removed.push(log.path);
		} else kept.push(log);
	}

	let total = kept.reduce((sum, log) => sum + log.size, 0);

	for (const log of kept) {
		if (total <= maxBytes) break;

		if (protectedLog(log)) continue;
		rmSync(log.path, { force: true });
		removed.push(log.path);
		total -= log.size;
	}

	return removed;
}

/**
 * The logs the prune leaves: those of the jobs that run or still have
 * leftovers in this registry, and of every job whose crash record is on disk
 * now (another session's, or this one's). Read right before a prune, never
 * earlier: a job admitted in between is protected by then.
 */
export function protectedJobLogs(cwd: string): Set<string> {
	const logs = new Set(
		listJobs().flatMap((job) => (job.state === "running" || job.leftovers !== undefined ? [job.logPath] : [])),
	);

	for (const entry of readJobRecords(jobRecordsDir(cwd))) if ("record" in entry) logs.add(entry.record.logPath);

	return logs;
}
