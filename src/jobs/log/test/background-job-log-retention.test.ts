import {
	closeSync,
	existsSync,
	mkdirSync,
	rmSync,
	statSync,
	symlinkSync,
	truncateSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pruneJobLogs } from "../background-job-log-retention.ts";
import { createLog } from "../../background-jobs.ts";
import { holderPathFor } from "../job-log-holders.ts";
import type { OpenFiles } from "../job-log-open-files.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";

const NOW = 1_700_000_000_000;

const SECOND_MS = 1000;

const HOUR_MS = 60 * 60 * 1000;

const MIB = 1024 * 1024;

// WARNING: the real scan of open files keeps a log while any process of this user started after it and cannot be inspected, which another program on a busy machine often causes: a test of what goes passes its own.
const NOTHING_OPEN: OpenFiles = { open: new Map(), byInodeOnly: false, unreadable: [] };

const readOpenFiles = () => NOTHING_OPEN;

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
	void it("removes the oldest logs, also a subagent's, until all logs fit the size bound, however young", () => {
		const root = privateRoot();
		const oldest = log(join(root, "s1", "builder"), "j-0001", 100, 3 * HOUR_MS);
		const middle = log(join(root, "s2"), "j-0002", 100, 2 * HOUR_MS);
		const newest = log(join(root, "s2"), "j-0003", 100, 1 * HOUR_MS);
		const other = join(root, "s2", "notes.txt");

		writeFileSync(other, "not a log");

		const removed = pruneJobLogs(root, NOW, { maxBytes: 250, keep: new Set(), readOpenFiles });

		assert.deepEqual(removed, [oldest]);
		assert.equal(existsSync(middle), true);
		assert.equal(existsSync(newest), true);
		assert.equal(existsSync(other), true, "only job logs are touched");
	});

	void it("keeps every log, however old, while all of them fit in 256 MiB, and removes the oldest past it", () => {
		const root = privateRoot();
		const old = log(join(root, "s1"), "j-0001", 128 * MIB, 30 * 24 * HOUR_MS);

		log(join(root, "s2"), "j-0002", 128 * MIB, 2 * HOUR_MS);
		assert.deepEqual(pruneJobLogs(root, NOW, { keep: new Set(), readOpenFiles }), []);
		log(join(root, "s2"), "j-0003", 1, HOUR_MS);
		assert.deepEqual(pruneJobLogs(root, NOW, { keep: new Set(), readOpenFiles }), [old]);
	});

	void it("never removes a kept log, which still counts toward the size bound", () => {
		const root = privateRoot();
		const running = log(join(root, "s1"), "j-0001", 200, 9 * HOUR_MS);
		const done = log(join(root, "s1"), "j-0002", 100, 1 * HOUR_MS);

		const removed = pruneJobLogs(root, NOW, { maxBytes: 250, keep: new Set([running]), readOpenFiles });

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

		assert.deepEqual(pruneJobLogs(root, NOW, { maxBytes: 10, keep: new Set(), readOpenFiles }), []);
		assert.equal(existsSync(target), true);
	});

	void it("refuses a root another user could have planted, naming it", () => {
		const root = join(createTestDir(), "pi-jobs");

		mkdirSync(root, { mode: 0o777 });

		assert.throws(() => pruneJobLogs(root, NOW, { keep: new Set() }), /the job log root .* is open to other users/);
	});

	void it("leaves a log changed within the last minute, which a job may have just created or still write", () => {
		const root = privateRoot();
		const fresh = log(join(root, "s1"), "j-0001", 100, 59 * SECOND_MS);
		const stale = log(join(root, "s1"), "j-0002", 100, 61 * SECOND_MS);

		assert.deepEqual(pruneJobLogs(root, NOW, { maxBytes: 50, keep: new Set(), readOpenFiles }), [stale]);
		assert.equal(existsSync(fresh), true);
	});

	void it("does nothing without a root, or without job logs", () => {
		const root = privateRoot();

		assert.deepEqual(pruneJobLogs(join(root, "missing"), NOW, { keep: new Set() }), []);
		mkdirSync(join(root, "s1"));
		writeFileSync(join(root, "s1", "owner.json"), "{}");
		assert.deepEqual(pruneJobLogs(root, NOW, { maxBytes: 0, keep: new Set(), readOpenFiles }), []);
	});

	void it("never removes a log that took the chosen log's name while the prune ran (round 3 F9)", () => {
		const root = privateRoot();
		const old = log(join(root, "s1"), "j-0001", 100, 3 * HOUR_MS);

		const removed = pruneJobLogs(root, NOW, {
			maxBytes: 0,
			keep: new Set(),
			readOpenFiles: () => {
				rmSync(old);
				const reused = createLog(() => old, { version: 1, starter: { pid: process.pid, startedAt: NOW } });

				closeSync(reused.fd);
				rmSync(holderPathFor(old));

				return NOTHING_OPEN;
			},
		});

		assert.deepEqual(removed, []);
		assert.ok(existsSync(old), "the new file at the reused name is still there");
	});

	void it("never removes a log a process still has open, nor any log when the open files cannot be listed (round 3 F10)", () => {
		const root = privateRoot();
		const old = log(join(root, "s1"), "j-0001", 100, 3 * HOUR_MS);

		const { dev, ino } = statSync(old);

		const cases: OpenFiles[] = [
			{ ...NOTHING_OPEN, open: new Map([[`${dev}:${ino}`, 4242]]) },
			{ ...NOTHING_OPEN, failure: "lsof could not run" },
		];

		for (const files of cases) {
			const removed = pruneJobLogs(root, NOW, { maxBytes: 0, keep: new Set(), readOpenFiles: () => files });

			assert.deepEqual(removed, [], files.failure ?? "open");
			assert.ok(existsSync(old));
		}
	});
});
