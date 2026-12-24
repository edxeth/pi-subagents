import {
	closeSync,
	existsSync,
	mkdirSync,
	rmSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { JOB_LOG_PRUNE_GRACE_MS, pruneJobLogs } from "../background-job-log-retention.ts";
import { createLog } from "../../background-jobs.ts";
import { JOB_LOGS_MAX_BYTES } from "../job-log-folders.ts";
import { holderPathFor } from "../job-log-holders.ts";
import type { OpenFiles } from "../job-log-open-files.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";

const NOW = 1_700_000_000_000;

const HOUR_MS = 60 * 60 * 1000;

function privateRoot() {
	const root = join(createTestDir(), "pi-jobs");

	mkdirSync(root, { mode: 0o700 });

	return root;
}

function log(folder: string, id: string, size: number, ageMs: number) {
	mkdirSync(folder, { recursive: true });
	const path = join(folder, `${id}.log`);

	writeFileSync(path, "");
	truncateSync(path, size);
	utimesSync(path, (NOW - ageMs) / 1000, (NOW - ageMs) / 1000);

	return path;
}

void describe("background job log retention", () => {
	void it("the bound is 256 MiB across all job logs", () => {
		assert.equal(JOB_LOGS_MAX_BYTES, 256 * 1024 * 1024);
	});

	void it("removes the oldest logs, also a subagent's, until all logs fit the size bound, however young", () => {
		const root = privateRoot();
		const oldest = log(join(root, "s1", "builder"), "j-0001", 100, 3 * HOUR_MS);
		const middle = log(join(root, "s2"), "j-0002", 100, 2 * HOUR_MS);
		const newest = log(join(root, "s2"), "j-0003", 100, 1 * HOUR_MS);
		const other = join(root, "s2", "notes.txt");

		writeFileSync(other, "not a log");

		const removed = pruneJobLogs(root, NOW, { maxBytes: 250, keep: new Set() });

		assert.deepEqual(removed, [oldest]);
		assert.equal(existsSync(middle), true);
		assert.equal(existsSync(newest), true);
		assert.equal(existsSync(other), true, "only job logs are touched");
	});

	void it("keeps every log while all of them fit, however old", () => {
		const root = privateRoot();
		const old = log(join(root, "s1"), "j-0001", 100, 30 * 24 * HOUR_MS);

		assert.deepEqual(pruneJobLogs(root, NOW, { keep: new Set() }), []);
		assert.equal(existsSync(old), true);
	});

	void it("never removes a kept log, which still counts toward the size bound", () => {
		const root = privateRoot();
		const running = log(join(root, "s1"), "j-0001", 200, 9 * HOUR_MS);
		const done = log(join(root, "s1"), "j-0002", 100, 1 * HOUR_MS);

		const removed = pruneJobLogs(root, NOW, { maxBytes: 250, keep: new Set([running]) });

		assert.deepEqual(removed, [done], "the kept log is old and large, so the other one goes");
		assert.equal(existsSync(running), true);
	});

	void it("never follows a link: a linked session folder, subagent folder or log is not ours", () => {
		const root = privateRoot();
		const elsewhere = createTestDir();
		const target = log(elsewhere, "j-0001", 1000, 9 * HOUR_MS);

		symlinkSync(elsewhere, join(root, "s1"));
		mkdirSync(join(root, "s2"));
		symlinkSync(elsewhere, join(root, "s2", "builder"));
		symlinkSync(target, join(root, "s2", "j-0002.log"));

		assert.deepEqual(pruneJobLogs(root, NOW, { maxBytes: 10, keep: new Set() }), []);
		assert.equal(existsSync(target), true);
	});

	void it("refuses a root another user could have planted, naming it", () => {
		const root = join(createTestDir(), "pi-jobs");

		mkdirSync(root, { mode: 0o777 });

		assert.throws(() => pruneJobLogs(root, NOW, { keep: new Set() }), /the job log root .* is open to other users/);
	});

	void it("leaves a log changed within the grace, which a job may have just created or still write", () => {
		const root = privateRoot();
		const fresh = log(join(root, "s1"), "j-0001", 100, JOB_LOG_PRUNE_GRACE_MS / 2);
		const stale = log(join(root, "s1"), "j-0002", 100, JOB_LOG_PRUNE_GRACE_MS * 2);

		assert.deepEqual(pruneJobLogs(root, NOW, { maxBytes: 50, keep: new Set() }), [stale]);
		assert.equal(existsSync(fresh), true);
		assert.equal(JOB_LOG_PRUNE_GRACE_MS, 60 * 1000);
	});

	void it("does nothing without a root, or without job logs", () => {
		const root = privateRoot();

		assert.deepEqual(pruneJobLogs(join(root, "missing"), NOW, { keep: new Set() }), []);
		mkdirSync(join(root, "s1"));
		writeFileSync(join(root, "s1", "owner.json"), "{}");
		assert.deepEqual(pruneJobLogs(root, NOW, { maxBytes: 0, keep: new Set() }), []);
	});

	void it("never removes a log that took the chosen log's name while the prune ran (round 3 F9)", () => {
		const root = privateRoot();
		const old = log(join(root, "s1"), "j-0001", 100, 3 * HOUR_MS);
		const nothingOpen: OpenFiles = { open: new Map(), byInodeOnly: false, unreadable: [] };

		const removed = pruneJobLogs(root, NOW, {
			maxBytes: 0,
			keep: new Set(),
			readOpenFiles: () => {
				rmSync(old);
				const reused = createLog(() => old, { version: 1, starter: { pid: process.pid, startedAt: NOW } });

				closeSync(reused.fd);
				rmSync(holderPathFor(old));

				return nothingOpen;
			},
		});

		assert.deepEqual(removed, []);
		assert.ok(existsSync(old), "the new file at the reused name is still there");
	});

	void it("never removes a log a process still has open (round 3 F10)", () => {
		const root = privateRoot();
		const old = log(join(root, "s1"), "j-0001", 100, 3 * HOUR_MS);

		const removed = pruneJobLogs(root, NOW, {
			maxBytes: 0,
			keep: new Set(),
			readOpenFiles: () => ({ open: new Map(), byInodeOnly: false, unreadable: [], failure: "lsof could not run" }),
		});

		assert.deepEqual(removed, []);
		assert.ok(existsSync(old));
	});
});
