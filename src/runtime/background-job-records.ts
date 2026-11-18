import { type Dirent, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { getArtifactProjectName, getArtifactStorageRoot } from "../artifact-storage.ts";

const PROCESS_BIRTH = Type.Object({ pid: Type.Integer({ minimum: 1 }), startedAt: Type.Number() });

const JOB_RECORD = Type.Object({
	version: Type.Literal(1),
	sessionId: Type.String(),
	jobId: Type.String(),
	command: Type.String(),
	cwd: Type.String(),
	logPath: Type.String(),
	job: PROCESS_BIRTH,
	owner: PROCESS_BIRTH,
});

export type JobRecord = Static<typeof JOB_RECORD>;

type ReadJobRecord = { path: string; record: JobRecord } | { path: string; error: string };

const RECORD_FILE = /\.json$/;

function fileNameSegment(text: string) {
	return text.replace(/[^A-Za-z0-9._-]/g, "_");
}

export function jobRecordsDir(cwd: string) {
	return join(getArtifactStorageRoot(), getArtifactProjectName(cwd), "background-jobs");
}

export function writeJobRecord(dir: string, record: JobRecord) {
	const path = join(dir, `${fileNameSegment(record.sessionId)}-${fileNameSegment(record.jobId)}.json`);
	const temporary = `${path}.tmp-${process.pid}`;

	mkdirSync(dir, { recursive: true });
	writeFileSync(temporary, JSON.stringify(record));
	renameSync(temporary, path);

	return path;
}

export function removeJobRecord(path: string) {
	rmSync(path, { force: true });
}

function readJobRecord(path: string) {
	let parsed: unknown;

	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		return { path, error: error instanceof Error ? error.message : String(error) } satisfies ReadJobRecord;
	}

	if (!Value.Check(JOB_RECORD, parsed))
		return { path, error: "the file is not a job record (version 1)" } satisfies ReadJobRecord;

	return { path, record: parsed } satisfies ReadJobRecord;
}

export function readJobRecords(dir: string) {
	let entries: Dirent[];

	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return [] satisfies ReadJobRecord[];

		throw error;
	}

	const records: ReadJobRecord[] = entries
		.flatMap((entry) => (entry.isFile() && RECORD_FILE.test(entry.name) ? [entry.name] : []))
		.toSorted()
		.map((name) => readJobRecord(join(dir, name)));

	return records;
}
