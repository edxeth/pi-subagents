import { type Dirent, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { getArtifactProjectName, getArtifactStorageRoot } from "../artifact-storage.ts";

/**
 * The crash records of background jobs (ADR 0007 item 8): one file per
 * running job, `<artifact root>/<project>/background-jobs/<session id>-<job
 * id>.json`, written by the registry once the job's process is known and
 * removed once its processes are known gone (`background-jobs.ts`). A real
 * session end stops the jobs and removes their records; a crash of the Pi
 * process (SIGKILL, the OOM killer) removes nothing, and the records are
 * what the sweep at the next session start in the project reads
 * (`background-job-sweep.ts`) to find the jobs that nobody stopped.
 *
 * A record names processes by their birth (pid and start time), never by
 * the number alone: the kernel reuses pids, and a sweep that signaled a
 * number could hit a process that is not the job's. The owner is the Pi
 * process that started the job; while it runs, its registry owns the job
 * and the sweep leaves the record alone.
 *
 * The project folder is the artifact project name (the basename of the
 * repository root): two checkouts with the same name share it, which is
 * harmless, as the processes' identities decide, not the folder.
 */

/** A process with its birth: `startedAt` in milliseconds since the epoch, as `Date.now()` gives it. */
const PROCESS_BIRTH = Type.Object({ pid: Type.Integer({ minimum: 1 }), startedAt: Type.Number() });

const JOB_RECORD = Type.Object({
	version: Type.Literal(1),
	sessionId: Type.String(),
	jobId: Type.String(),
	command: Type.String(),
	cwd: Type.String(),
	logPath: Type.String(),
	/** The job's shell; its pid is its process group. */
	job: PROCESS_BIRTH,
	/** The Pi process that started the job. */
	owner: PROCESS_BIRTH,
});

export type JobRecord = Static<typeof JOB_RECORD>;

/** A record file, or one the sweep cannot read (then it names it with the reason and leaves it). */
export type ReadJobRecord = { path: string; record: JobRecord } | { path: string; error: string };

const RECORD_FILE = /\.json$/;

/** One path segment of letters, digits, `.`, `_` and `-`: a session id read from a file is not validated by Pi. */
function fileNameSegment(text: string): string {
	return text.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function jobRecordsDir(cwd: string): string {
	return join(getArtifactStorageRoot(), getArtifactProjectName(cwd), "background-jobs");
}

/** Write the record whole: a temporary file, then one rename, so a sweep never reads a half-written record. */
export function writeJobRecord(dir: string, record: JobRecord): string {
	const path = join(dir, `${fileNameSegment(record.sessionId)}-${fileNameSegment(record.jobId)}.json`);
	const temporary = `${path}.tmp-${process.pid}`;

	mkdirSync(dir, { recursive: true });
	writeFileSync(temporary, JSON.stringify(record));
	renameSync(temporary, path);

	return path;
}

/** Remove a record; a record already gone is fine (the sweep and the registry may both remove one). */
export function removeJobRecord(path: string): void {
	rmSync(path, { force: true });
}

function readJobRecord(path: string): ReadJobRecord {
	let parsed: unknown;

	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { path, error: error instanceof Error ? error.message : String(error) };
	}

	if (!Value.Check(JOB_RECORD, parsed)) return { path, error: "the file is not a job record (version 1)" };

	return { path, record: parsed };
}

/** Every record file of the folder, in name order; a missing folder holds none. Folders, links and other files are not ours. */
export function readJobRecords(dir: string): ReadJobRecord[] {
	let entries: Dirent[];

	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [];

		throw error;
	}

	return entries
		.flatMap((entry) => (entry.isFile() && RECORD_FILE.test(entry.name) ? [entry.name] : []))
		.toSorted()
		.map((name) => readJobRecord(join(dir, name)));
}
