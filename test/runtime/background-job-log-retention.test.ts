import { existsSync, mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	JOB_LOG_MAX_AGE_MS,
	JOB_LOG_PRUNE_GRACE_MS,
	JOB_LOGS_MAX_BYTES,
	pruneJobLogs,
} from "../../src/runtime/background-job-log-retention.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

const NOW = 1_700_000_000_000;

const HOUR_MS = 60 * 60 * 1000;

/** A log of `size` bytes under `<artifacts>/<session>/background-command/`, last written `ageMs` ago. */
function log(artifacts: string, session: string, id: string, size: number, ageMs: number): string {
	const dir = join(artifacts, session, "background-command");

	mkdirSync(dir, { recursive: true });
	const path = join(dir, `${id}.log`);

	writeFileSync(path, "x".repeat(size));
	utimesSync(path, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);

	return path;
}

void describe("background job log retention", () => {
	void it("the bounds are 7 days and 256 MiB", () => {
		assert.equal(JOB_LOG_MAX_AGE_MS, 7 * 24 * HOUR_MS);
		assert.equal(JOB_LOGS_MAX_BYTES, 256 * 1024 * 1024);
	});

	void it("removes logs older than the age bound, then the oldest until the project's logs fit the size bound", () => {
		const artifacts = createTestDir();
		const old = log(artifacts, "s1", "j-0001", 10, 8 * 24 * HOUR_MS);
		const oldest = log(artifacts, "s1", "j-0002", 100, 3 * HOUR_MS);
		const middle = log(artifacts, "s2", "j-0003", 100, 2 * HOUR_MS);
		const newest = log(artifacts, "s2", "j-0004", 100, 1 * HOUR_MS);
		const other = join(artifacts, "s2", "notes.txt");

		writeFileSync(other, "not a log");

		const removed = pruneJobLogs(artifacts, NOW, { maxAgeMs: 7 * 24 * HOUR_MS, maxBytes: 250, keep: new Set() });

		assert.deepEqual(removed, [old, oldest]);
		assert.equal(existsSync(middle), true);
		assert.equal(existsSync(newest), true);
		assert.equal(existsSync(other), true, "only job logs are touched");
	});

	void it("never removes a kept log, which still counts toward the size bound", () => {
		const artifacts = createTestDir();
		const running = log(artifacts, "s1", "j-0001", 200, 9 * 24 * HOUR_MS);
		const done = log(artifacts, "s1", "j-0002", 100, 1 * HOUR_MS);

		const removed = pruneJobLogs(artifacts, NOW, {
			maxAgeMs: 7 * 24 * HOUR_MS,
			maxBytes: 250,
			keep: new Set([running]),
		});

		assert.deepEqual(removed, [done], "the kept log is old and large, so the other one goes");
		assert.equal(existsSync(running), true);
	});

	void it("never follows a link: a linked job log folder or session folder is not ours", () => {
		const artifacts = createTestDir();
		const elsewhere = createTestDir();
		const target = join(elsewhere, "j-0001.log");

		writeFileSync(target, "not ours\n");
		utimesSync(target, (NOW - 9 * 24 * HOUR_MS) / 1000, (NOW - 9 * 24 * HOUR_MS) / 1000);
		mkdirSync(join(artifacts, "s1"), { recursive: true });
		symlinkSync(elsewhere, join(artifacts, "s1", "background-command"));
		symlinkSync(elsewhere, join(artifacts, "s2"));
		mkdirSync(join(artifacts, "s3", "background-command"), { recursive: true });
		symlinkSync(target, join(artifacts, "s3", "background-command", "j-0002.log"));

		assert.deepEqual(pruneJobLogs(artifacts, NOW, { keep: new Set() }), []);
		assert.equal(existsSync(target), true);
	});

	void it("leaves a log changed within the grace, which a job may have just created or still write", () => {
		const artifacts = createTestDir();
		const fresh = log(artifacts, "s1", "j-0001", 100, JOB_LOG_PRUNE_GRACE_MS / 2);
		const stale = log(artifacts, "s1", "j-0002", 100, JOB_LOG_PRUNE_GRACE_MS * 2);

		assert.deepEqual(pruneJobLogs(artifacts, NOW, { maxBytes: 50, keep: new Set() }), [stale]);
		assert.equal(existsSync(fresh), true);
		assert.equal(JOB_LOG_PRUNE_GRACE_MS, 60 * 1000);
	});

	void it("does nothing for a project without artifacts, or without job logs", () => {
		const artifacts = createTestDir();

		assert.deepEqual(pruneJobLogs(join(artifacts, "missing"), NOW, { keep: new Set() }), []);
		mkdirSync(join(artifacts, "s1", "background-command"), { recursive: true });
		writeFileSync(join(artifacts, "s1", "task.md"), "a session artifact");
		assert.deepEqual(pruneJobLogs(artifacts, NOW, { keep: new Set() }), []);
	});
});
