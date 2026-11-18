import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type JobRecord,
	jobRecordsDir,
	readJobRecords,
	removeJobRecord,
	writeJobRecord,
} from "../background-job-records.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";

function record(overrides: Partial<JobRecord> = {}) {
	const jobRecord: JobRecord = {
		version: 1,
		sessionId: "0192f0a1-6b2c-7d3e-8f4a-5b6c7d8e9f0a",
		jobId: "j-1a2b",
		command: "sleep 30",
		cwd: "/work/project",
		logPath: "/work/artifacts/j-1a2b.log",
		job: { pid: 4242, startedAt: 1_700_000_000_000 },
		owner: { pid: 4000, startedAt: 1_699_999_000_000 },
		...overrides,
	};

	return jobRecord;
}

void describe("background job records", () => {
	void it("files the records of a project under its artifact root, next to the sessions' artifacts", () => {
		const artifactRoot = createTestDir();
		const project = join(createTestDir(), "my-project");

		mkdirSync(join(project, ".git"), { recursive: true });
		process.env.PI_ARTIFACT_PROJECT_ROOT = artifactRoot;
		assert.equal(jobRecordsDir(join(project, "src")), join(artifactRoot, "my-project", "background-jobs"));
	});

	void it("writes a record once the job's process is known, reads it back, and removes it", () => {
		const dir = join(createTestDir(), "background-jobs");
		const written = record();
		const path = writeJobRecord(dir, written);

		assert.equal(path, join(dir, `${written.sessionId}-${written.jobId}.json`));
		assert.deepEqual(readdirSync(dir), [`${written.sessionId}-${written.jobId}.json`], "no temporary file is left");
		assert.deepEqual(readJobRecords(dir), [{ path, record: written }]);
		removeJobRecord(path);
		assert.equal(existsSync(path), false);
		removeJobRecord(path);
		assert.deepEqual(readJobRecords(dir), []);
	});

	void it("names the file after a session id with only safe characters", () => {
		const dir = createTestDir();
		const path = writeJobRecord(dir, record({ sessionId: "../odd id/with:colons" }));

		assert.equal(path, join(dir, ".._odd_id_with_colons-j-1a2b.json"));
	});

	void it("reports a record it cannot read with its path, and skips what is not a record", () => {
		const dir = createTestDir();

		writeFileSync(join(dir, "s-j-0000.json"), "{ not json");
		writeFileSync(join(dir, "s-j-0001.json"), JSON.stringify({ version: 2, jobId: "j-0001" }));
		writeFileSync(join(dir, "s-j-0002.json.tmp-123"), JSON.stringify(record()));
		writeFileSync(join(dir, "notes.txt"), "not ours");
		mkdirSync(join(dir, "folder.json"));
		const read = readJobRecords(dir);

		assert.deepEqual(
			read.map((entry) =>
				"error" in entry ? { path: entry.path, failed: true } : { path: entry.path, failed: false },
			),
			[
				{ path: join(dir, "s-j-0000.json"), failed: true },
				{ path: join(dir, "s-j-0001.json"), failed: true },
			],
		);
		assert.match(read[0] && "error" in read[0] ? read[0].error : "", /JSON/);
		assert.match(read[1] && "error" in read[1] ? read[1].error : "", /not a job record/);
		assert.deepEqual(readJobRecords(join(dir, "missing")), [], "a project without records");
		assert.equal(readFileSync(join(dir, "notes.txt"), "utf8"), "not ours");
	});
});
