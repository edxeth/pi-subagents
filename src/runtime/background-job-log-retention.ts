import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { JOB_LOG_FOLDER } from "./background-job-log.ts";
import { jobRecordsDir, readJobRecords } from "./background-job-records.ts";
import { listJobs } from "./background-jobs.ts";

export const JOB_LOG_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export const JOB_LOGS_MAX_BYTES = 256 * 1024 * 1024;

export const JOB_LOG_PRUNE_GRACE_MS = 60 * 1000;

const LOG_FILE = /\.log$/;

export interface PruneJobLogsOptions {
	maxAgeMs?: number;
	maxBytes?: number;
	keep: ReadonlySet<string>;
}

interface JobLogFile {
	path: string;
	size: number;
	mtimeMs: number;
}

function folderNames(dir: string) {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];

		throw error;
	}
}

function sessionJobLogs(sessionDir: string) {
	const folder = join(sessionDir, JOB_LOG_FOLDER);

	if (!lstatSync(folder, { throwIfNoEntry: false })?.isDirectory()) return [] satisfies JobLogFile[];

	return readdirSync(folder).flatMap((name) => {
		if (!LOG_FILE.test(name)) return [];
		const path = join(folder, name);
		const stats = lstatSync(path, { throwIfNoEntry: false });

		return stats?.isFile() ? [{ path, size: stats.size, mtimeMs: stats.mtimeMs }] : [];
	});
}

export function pruneJobLogs(projectArtifactsDir: string, now: number, options: PruneJobLogsOptions) {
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

export function protectedJobLogs(cwd: string) {
	const logs = new Set(
		listJobs().flatMap((job) => (job.state === "running" || job.leftovers !== undefined ? [job.logPath] : [])),
	);

	for (const entry of readJobRecords(jobRecordsDir(cwd))) if ("record" in entry) logs.add(entry.record.logPath);

	return logs;
}
