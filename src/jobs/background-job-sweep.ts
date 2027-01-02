import { birthState, liveMembers, readAllProcessRows, signalGroup, stopGroup } from "./background-job-group.ts";
import { pruneAllJobLogs, recordsDirsUnderRoot, sweepJobLogFolders } from "./log/background-job-log-retention.ts";
import { type JobRecord, jobRecordsDir, readJobRecords, removeJobRecord } from "./background-job-records.ts";
import { listJobs } from "./background-jobs.ts";
import { createProcessGroupInspector } from "../process/process-group-liveness.ts";
import {
	type ProcessRow,
	type ProcessTableReader,
	readProcessTableWithPs,
	startedNear,
} from "../process/process-table.ts";

type SweptJob = { jobId: string; sessionId: string; pid: number; logPath: string };

// WARNING: a type, not an interface, so that the whole result fits the trace log's JSON.
export type JobSweepResult = {
	stopped: Array<SweptJob & { seenStopped: boolean }>;
	ended: SweptJob[];
	kept: Array<{ path: string; reason: string }>;
	keptLogFolders: Array<{ path: string; reason: string }>;
	prunedLogs: string[];
};

export interface JobSweepOptions {
	cwd: string;
	ownPid?: number;
	readProcessTable?: ProcessTableReader;
}

function swept(record: JobRecord) {
	return {
		jobId: record.jobId,
		sessionId: record.sessionId,
		pid: record.job.pid,
		logPath: record.logPath,
	} satisfies SweptJob;
}

function ownerState(record: JobRecord, rows: ProcessRow[], ownPid: number, now: number) {
	if (record.owner.pid === ownPid) {
		const held = listJobs().some((job) => job.pid === record.job.pid && job.startedAt === record.job.startedAt);

		return held ? "alive" : "gone";
	}

	return birthState(record.owner, rows, now);
}

interface SweepRun {
	rows: ProcessRow[];
	now: number;
	ownPid: number;
	readProcessTable: ProcessTableReader;
	result: JobSweepResult;
}

async function sweepRecord(run: SweepRun, path: string, record: JobRecord) {
	const owner = ownerState(record, run.rows, run.ownPid, run.now);

	if (owner === "alive") return true;

	if (owner === "unproven") {
		run.result.kept.push({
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
		run.result.kept.push({
			path,
			reason:
				`a process with pid ${pid} runs, but it is not the shell of job ${record.jobId} (it started at another time); ` +
				`if the job's processes are gone, delete the record`,
		});

		return true;
	}

	if (leader === undefined && members.length > 0) {
		run.result.kept.push({
			path,
			reason:
				`the shell of job ${record.jobId} has ended, and its process group ${pid} still holds ` +
				`${members.length} ${members.length === 1 ? "process" : "processes"} (${members.map((member) => member.pid).join(", ")}) ` +
				`that may be the command's leftovers; check them with ps before stopping them by hand`,
		});

		return true;
	}

	if (members.length === 0) {
		removeJobRecord(path);
		run.result.ended.push(swept(record));

		return false;
	}

	signalGroup(pid, "SIGTERM");
	const seenStopped = await stopGroup(pid, createProcessGroupInspector({ readProcessTable: run.readProcessTable }));

	if (seenStopped) removeJobRecord(path);
	run.result.stopped.push({ ...swept(record), seenStopped });

	return !seenStopped;
}

export async function sweepLeftoverJobs(options: JobSweepOptions) {
	const result: JobSweepResult = { stopped: [], ended: [], kept: [], keptLogFolders: [], prunedLogs: [] };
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
		const { rows, error: unread } = await readAllProcessRows(readProcessTable);

		if (unread !== undefined) {
			result.kept.push({
				path: jobRecordsDir(options.cwd),
				reason: `the process table could not be read ${unread}`,
			});
		}

		const run: SweepRun | undefined = rows && {
			rows,
			now: Date.now(),
			ownPid: options.ownPid ?? process.pid,
			readProcessTable,
			result,
		};

		for (const entry of entries) {
			if ("error" in entry) {
				result.kept.push({ path: entry.path, reason: `the record could not be read: ${entry.error}` });

				continue;
			}

			// oxlint-disable-next-line no-await-in-loop -- One record at a time: a stop awaits its group, and the result keeps the records' order.
			if (run !== undefined) await sweepRecord(run, entry.path, entry.record);
		}
	}

	await sweepJobLogFolders({
		ownPid: options.ownPid,
		readProcessTable: options.readProcessTable,
		onKept: (path, reason) => result.keptLogFolders.push({ path, reason }),
	});
	result.prunedLogs = pruneAllJobLogs();

	return result;
}
