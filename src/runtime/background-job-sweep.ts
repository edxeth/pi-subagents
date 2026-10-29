import { getProjectArtifactsDir } from "../artifact-storage.ts";
import { liveMembers, signalGroup, stopGroup } from "./background-job-group.ts";
import { protectedJobLogs, pruneJobLogs } from "./background-job-log-retention.ts";
import { type JobRecord, jobRecordsDir, readJobRecords, removeJobRecord } from "./background-job-records.ts";
import { listJobs } from "./background-jobs.ts";
import {
	createProcessGroupInspector,
	PS_IDENTITY_ARGS,
	type ProcessRow,
	type ProcessTableReader,
	readProcessRows,
	readProcessTableWithPs,
	startedNear,
} from "./process-group-liveness.ts";

/**
 * The sweep of background jobs at a session start (ADR 0007 item 8): a real
 * session end stops the session's jobs, but a crash of the Pi process
 * (SIGKILL, the OOM killer, a machine failure) stops nothing, and the jobs
 * run on with nobody to report to. Each job's crash record
 * (`background-job-records.ts`) names the job's shell and the Pi process
 * that started it, both with their births. When a top-level session starts
 * in the project, this sweep reads the records and, for each one whose
 * owner is gone, stops the job's process group when the job's shell is
 * proven still there, removes the record of a job that has ended, and
 * reports what it cannot prove.
 *
 * Proof, from one `ps` listing: a process is the recorded one when its pid
 * is listed with a start time within the tolerance of the recorded one
 * (`startedNear`); a pid alone is a number the kernel reuses. The owner is
 * gone only when its pid is not listed or is listed as a zombie. An owner
 * pid listed with another birth is unproven: the kernel may have reused the
 * number, or a clock step since the start may have moved the two births by
 * different whole seconds (`etime` truncates each one on its own), and a
 * sweep that took that for "gone" could stop a live session's job. Such a
 * record is kept and reported, never judged. The job's group is signaled
 * only when its leader, the shell, is the recorded one: a pid in use as a
 * process group id is not handed out again, so the group then is the
 * job's. A group whose leader is gone may hold the command's leftovers, or
 * an unrelated group that got the number later: it is reported, never
 * signaled. A clock stepped by more than the tolerance between the start
 * and the sweep leaves a running job unproven: it is reported too, with a
 * hint to check by hand.
 *
 * Records whose owner is this process belong to its registry: a job the
 * registry still holds is skipped; one it does not hold came from a session
 * that ended in this process without seeing its stop complete, so the record
 * is judged like any other.
 *
 * The sweep also prunes the project's job logs
 * (`background-job-log-retention.ts`), keeping the logs of the jobs that
 * run or still have leftovers: this registry's, and every job whose record
 * is on disk, read again right before the prune, after the listing and the
 * stops, so a job admitted meanwhile by any session is protected. Loaded by
 * a dynamic import from `background-job-leftover-sweep.ts`, off the startup
 * path.
 */

export interface SweptJob {
	jobId: string;
	sessionId: string;
	command: string;
	pid: number;
	logPath: string;
}

export interface JobSweepNotice {
	/** Jobs still running without a session: their groups were signaled; `seenStopped` says whether the group went. */
	stopped: Array<SweptJob & { seenStopped: boolean }>;
	/** Jobs of which nothing runs any more: their records were removed. */
	ended: SweptJob[];
	/** Records that stay, each with the reason: nothing was signaled on their account. */
	kept: Array<{ path: string; reason: string }>;
	/** Job logs the retention removed. */
	prunedLogs: string[];
}

export interface JobSweepOptions {
	/** A folder in the project to sweep. */
	cwd: string;
	/** This process; its registry owns its own records. Default: `process.pid`. */
	ownPid?: number;
	/** Tests only: the process table reader instead of the system `ps`. */
	readProcessTable?: ProcessTableReader;
}

const ZOMBIE_STAT_PREFIX = "Z";

function swept(record: JobRecord): SweptJob {
	return {
		jobId: record.jobId,
		sessionId: record.sessionId,
		command: record.command,
		pid: record.job.pid,
		logPath: record.logPath,
	};
}

/**
 * The Pi process that started the job: `gone` (not listed, or a zombie),
 * `alive` (listed with the recorded birth), or `unproven` (listed with
 * another birth). This process's records are its registry's: a job it
 * still holds has its owner alive; one it no longer holds has it gone.
 */
function ownerState(record: JobRecord, rows: ProcessRow[], ownPid: number, now: number): "gone" | "alive" | "unproven" {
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

/** Judge one record; returns whether it stays on disk. */
async function sweepRecord(run: SweepRun, path: string, record: JobRecord): Promise<boolean> {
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

	// The leader is the job's shell, so the group is the job's: stop it as the session's end would have.
	signalGroup(pid, "SIGTERM");
	const seenStopped = await stopGroup(pid, createProcessGroupInspector({ readProcessTable: run.readProcessTable }));

	if (seenStopped) removeJobRecord(path);
	run.notice.stopped.push({ ...swept(record), seenStopped });

	return !seenStopped;
}

/** Sweep the records of the project that contains `options.cwd`, then prune its job logs. */
export async function sweepLeftoverJobs(options: JobSweepOptions): Promise<JobSweepNotice> {
	const notice: JobSweepNotice = { stopped: [], ended: [], kept: [], prunedLogs: [] };
	const entries = readJobRecords(jobRecordsDir(options.cwd));

	if (entries.length > 0) {
		const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
		let rows: ProcessRow[] | undefined;

		try {
			rows = readProcessRows(await readProcessTable(PS_IDENTITY_ARGS));
		} catch (error) {
			// Without a listing nothing is proven: every record stays, and the reason is named.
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

			// One record at a time: a stop awaits its group, and the notice keeps the records' order.
			// oxlint-disable-next-line no-await-in-loop
			if (rows !== undefined) await sweepRecord(run, entry.path, entry.record);
		}
	}

	notice.prunedLogs = pruneJobLogs(getProjectArtifactsDir(options.cwd), Date.now(), {
		keep: protectedJobLogs(options.cwd),
	});

	return notice;
}

export function isEmptyJobSweepNotice(notice: JobSweepNotice): boolean {
	return [notice.stopped, notice.ended, notice.kept, notice.prunedLogs].every((items) => items.length === 0);
}

/** One line per stopped job, ended job and kept record, and one for the pruned logs. */
export function formatJobSweepNotice(notice: JobSweepNotice): string {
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

	const pruned =
		notice.prunedLogs.length === 0
			? []
			: [
					`Removed ${notice.prunedLogs.length} old background job ${notice.prunedLogs.length === 1 ? "log" : "logs"} of this project.`,
				];

	return [...stopped, ...ended, ...kept, ...pruned].join("\n");
}
