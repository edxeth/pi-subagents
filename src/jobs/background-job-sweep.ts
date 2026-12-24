import { liveMembers, signalGroup, stopGroup } from "./background-job-group.ts";
import { pruneAllJobLogs, recordsDirsUnderRoot, sweepJobLogFolders } from "./log/background-job-log-retention.ts";
import { type JobRecord, jobRecordsDir, readJobRecords, removeJobRecord } from "./background-job-records.ts";
import { formatBinaryBytes } from "./log/background-job-log.ts";
import { listJobs } from "./background-jobs.ts";
import { JOB_LOGS_MAX_BYTES } from "./log/job-log-folders.ts";
import {
	createProcessGroupInspector,
	PS_IDENTITY_ARGS,
	type ProcessRow,
	type ProcessTableReader,
	readProcessRows,
	readProcessTableWithPs,
	startedNear,
} from "../process/process-group-liveness.ts";

export interface SweptJob {
	jobId: string;
	sessionId: string;
	command: string;
	pid: number;
	logPath: string;
}

export interface JobSweepNotice {
	stopped: Array<SweptJob & { seenStopped: boolean }>;
	ended: SweptJob[];
	kept: Array<{ path: string; reason: string }>;
	keptLogFolders: Array<{ path: string; reason: string }>;
	prunedLogs: string[];
}

export interface JobSweepOptions {
	cwd: string;
	ownPid?: number;
	readProcessTable?: ProcessTableReader;
}

const ZOMBIE_STAT_PREFIX = "Z";

function swept(record: JobRecord) {
	return {
		jobId: record.jobId,
		sessionId: record.sessionId,
		command: record.command,
		pid: record.job.pid,
		logPath: record.logPath,
	} satisfies SweptJob;
}

function ownerState(record: JobRecord, rows: ProcessRow[], ownPid: number, now: number) {
	if (record.owner.pid === ownPid) {
		const held = listJobs().some((job) => job.pid === record.job.pid && job.startedAt === record.job.startedAt);

		return held ? "alive" : "gone";
	}

	const owner = rows.find((row) => row.pid === record.owner.pid);

	if (owner === undefined || owner.stat.startsWith(ZOMBIE_STAT_PREFIX)) return "gone";

	return startedNear(owner, record.owner.startedAt, now) ? "alive" : "unproven";
}

interface SweepRun {
	rows: ProcessRow[];
	now: number;
	ownPid: number;
	readProcessTable: ProcessTableReader;
	notice: JobSweepNotice;
}

async function sweepRecord(run: SweepRun, path: string, record: JobRecord) {
	const owner = ownerState(record, run.rows, run.ownPid, run.now);

	if (owner === "alive") return true;

	if (owner === "unproven") {
		run.notice.kept.push({
			path,
			reason:
				`the process ${record.owner.pid} that started job ${record.jobId} in session ${record.sessionId} is listed with ` +
				`another start time, so the sweep cannot tell whether that session is gone; if the job's processes are gone, delete the record`,
		});

		return true;
	}

	const pid = record.job.pid;
	const leader = run.rows.find((row) => row.pid === pid);
	const members = liveMembers(run.rows, pid, run.now);

	if (leader !== undefined && !startedNear(leader, record.job.startedAt, run.now)) {
		run.notice.kept.push({
			path,
			reason:
				`a process with pid ${pid} runs, but it is not the shell of job ${record.jobId} (it started at another time); ` +
				`if the job's processes are gone, delete the record`,
		});

		return true;
	}

	if (leader === undefined && members.length > 0) {
		run.notice.kept.push({
			path,
			reason:
				`the shell of job ${record.jobId} (${record.command}) has ended, and its process group ${pid} still holds ` +
				`${members.length} ${members.length === 1 ? "process" : "processes"} (${members.map((member) => member.pid).join(", ")}) ` +
				`that may be the command's leftovers; check them with ps before stopping them by hand`,
		});

		return true;
	}

	if (members.length === 0) {
		removeJobRecord(path);
		run.notice.ended.push(swept(record));

		return false;
	}

	signalGroup(pid, "SIGTERM");
	const seenStopped = await stopGroup(pid, createProcessGroupInspector({ readProcessTable: run.readProcessTable }));

	if (seenStopped) removeJobRecord(path);
	run.notice.stopped.push({ ...swept(record), seenStopped });

	return !seenStopped;
}

export async function sweepLeftoverJobs(options: JobSweepOptions) {
	const notice: JobSweepNotice = { stopped: [], ended: [], kept: [], keptLogFolders: [], prunedLogs: [] };
	const dirs = [...new Set([jobRecordsDir(options.cwd), ...recordsDirsUnderRoot()])];

	const entries = dirs.flatMap((dir) => {
		try {
			return readJobRecords(dir);
		} catch (error) {
			if (!(error instanceof Error)) throw error;

			return [{ path: dir, error: error.message }];
		}
	});

	if (entries.length > 0) {
		const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
		let rows: ProcessRow[] | undefined;

		try {
			rows = readProcessRows(await readProcessTable(PS_IDENTITY_ARGS));
		} catch (error) {
			notice.kept.push({
				path: jobRecordsDir(options.cwd),
				reason: `the process table could not be read (ps): ${error instanceof Error ? error.message : String(error)}`,
			});
			rows = undefined;
		}

		if (rows === undefined && notice.kept.length === 0) {
			notice.kept.push({
				path: jobRecordsDir(options.cwd),
				reason: "the process table could not be read (ps printed a row it does not know)",
			});
		}

		const run: SweepRun = {
			rows: rows ?? [],
			now: Date.now(),
			ownPid: options.ownPid ?? process.pid,
			readProcessTable,
			notice,
		};

		for (const entry of entries) {
			if ("error" in entry) {
				notice.kept.push({ path: entry.path, reason: `the record could not be read: ${entry.error}` });

				continue;
			}

			// oxlint-disable-next-line no-await-in-loop -- One record at a time: a stop awaits its group, and the notice keeps the records' order.
			if (rows !== undefined) await sweepRecord(run, entry.path, entry.record);
		}
	}

	await sweepJobLogFolders({
		ownPid: options.ownPid,
		readProcessTable: options.readProcessTable,
		onKept: (path, reason) => notice.keptLogFolders.push({ path, reason }),
	});
	notice.prunedLogs = pruneAllJobLogs(Date.now());

	return notice;
}

export function isEmptyJobSweepNotice(notice: JobSweepNotice) {
	return [notice.stopped, notice.ended, notice.kept, notice.keptLogFolders, notice.prunedLogs].every(
		(items) => items.length === 0,
	);
}

export function formatJobSweepNotice(notice: JobSweepNotice) {
	const stopped = notice.stopped.map((item) =>
		item.seenStopped
			? `Stopped background job ${item.jobId} of session ${item.sessionId} (pid ${item.pid}), left running when that session's process ended: ${item.command}. Log: ${item.logPath}`
			: `Sent SIGTERM and SIGKILL to background job ${item.jobId} of session ${item.sessionId} (process group ${item.pid}), left running when that session's process ended, but its group was not seen stopped; stop it by hand if it still runs: ${item.command}`,
	);

	const ended = notice.ended.map(
		(item) =>
			`Background job ${item.jobId} of session ${item.sessionId} has ended, and nothing it ran is left; its record is removed. Log: ${item.logPath}`,
	);

	const kept = notice.kept.map((item) => `Kept the background job record ${item.path}: ${item.reason}`);
	const keptFolders = notice.keptLogFolders.map((item) => `Kept the job log folder ${item.path}: ${item.reason}`);

	const pruned =
		notice.prunedLogs.length === 0
			? []
			: [
					`Removed ${notice.prunedLogs.length} old background job ${notice.prunedLogs.length === 1 ? "log" : "logs"}: all job logs together are kept under ${formatBinaryBytes(JOB_LOGS_MAX_BYTES)}.`,
				];

	return [...stopped, ...ended, ...kept, ...keptFolders, ...pruned].join("\n");
}
