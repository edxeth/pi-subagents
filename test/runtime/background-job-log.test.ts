import { closeSync, readFileSync, statSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
	cutLog,
	LOG_CUT_MARKER_PREFIX,
	LOG_SIZE_LIMIT_BYTES,
	LOG_SIZE_POLL_MS,
	openNewLog,
	readLogTail,
	watchLogSize,
} from "../../src/runtime/background-job-log.ts";
import { assert, createTestDir, describe, it, waitUntil } from "../support/index.ts";

/** A few poll intervals, on a loaded machine. */
const WAIT_MS = 5000;

void describe("background job log", () => {
	void it("creates the log once: a second creation of the same path is refused", () => {
		const path = join(createTestDir(), "job.log");
		const fd = openNewLog(path);

		assert.ok(fd !== undefined, "a new log opens");
		closeSync(fd);
		assert.equal(openNewLog(path), undefined, "an existing log is never reused");
	});

	void it("the production limit is 64 MiB and the poll is sub-second", () => {
		assert.equal(LOG_SIZE_LIMIT_BYTES, 64 * 1024 * 1024);
		assert.ok(LOG_SIZE_POLL_MS > 0 && LOG_SIZE_POLL_MS < 1000);
	});

	void it("a cut truncates the log, leaves a marker, and a writer that holds the log in append mode continues after it", () => {
		const path = join(createTestDir(), "job.log");
		const fd = openNewLog(path);

		assert.ok(fd !== undefined);

		try {
			writeSync(fd, "early output\n".repeat(100));
			cutLog(path, 1024, 1);
			const marker = readFileSync(path, "utf8");

			assert.ok(marker.startsWith(LOG_CUT_MARKER_PREFIX), marker);
			assert.match(marker, /log cut at 1 KiB: earlier output was dropped \(cut 1\)\n$/);
			// The writer's descriptor is in append mode: its next write lands at the new end, not at its old offset.
			writeSync(fd, "later output\n");
			assert.equal(readFileSync(path, "utf8"), `${marker}later output\n`);
			assert.equal(statSync(path).size, marker.length + "later output\n".length, "no hole before the new output");
		} finally {
			closeSync(fd);
		}
	});

	void it("the watcher cuts the log each time it passes the limit while the writer lives, then stops with the writer", async () => {
		const path = join(createTestDir(), "job.log");
		const fd = openNewLog(path);

		assert.ok(fd !== undefined);
		const cuts: number[] = [];
		let alive = true;

		const stop = watchLogSize(path, { limitBytes: 1024, isWriterAlive: () => alive, onCut: (cut) => cuts.push(cut) });

		try {
			writeSync(fd, "x".repeat(2048));
			await waitUntil(() => cuts.length === 1, "the first cut", WAIT_MS);
			assert.ok(statSync(path).size < 1024, "the log is below the limit after the cut");
			writeSync(fd, "y".repeat(2048));
			await waitUntil(() => cuts.length === 2, "the second cut", WAIT_MS);
			assert.deepEqual(cuts, [1, 2]);
			assert.match(readFileSync(path, "utf8"), /\(cut 2\)\n$/);
			// A log at the limit exactly is not cut; only one that passed it.
			writeSync(fd, "z".repeat(1024 - statSync(path).size));
			await new Promise((resolve) => setTimeout(resolve, LOG_SIZE_POLL_MS * 3));
			assert.equal(cuts.length, 2);
			alive = false;
			writeSync(fd, "w".repeat(4096));
			await new Promise((resolve) => setTimeout(resolve, LOG_SIZE_POLL_MS * 3));
			assert.equal(cuts.length, 2, "nothing is cut once the writer is gone");
		} finally {
			stop();
			closeSync(fd);
		}
	});

	void it("stopping the watcher ends the polling, and a watcher of a missing log stops by itself", async () => {
		const dir = createTestDir();
		const cuts: number[] = [];

		const stop = watchLogSize(join(dir, "missing.log"), {
			limitBytes: 1,
			isWriterAlive: () => true,
			onCut: (cut) => cuts.push(cut),
		});

		await new Promise((resolve) => setTimeout(resolve, LOG_SIZE_POLL_MS * 3));
		stop();
		assert.deepEqual(cuts, []);
	});

	void it("readLogTail returns the last lines and whether the log has more before them", () => {
		const dir = createTestDir();
		const path = join(dir, "tail.log");

		writeFileSync(path, "one\ntwo\nthree\n");
		assert.deepEqual(readLogTail(path, 2), { lines: ["two", "three"], more: true });
		assert.deepEqual(readLogTail(path, 10), { lines: ["one", "two", "three"], more: false });
		writeFileSync(path, "");
		assert.deepEqual(readLogTail(path, 2), { lines: [], more: false });
		assert.deepEqual(readLogTail(join(dir, "missing.log"), 2), { lines: [], more: false });
		// Beyond the window the first line is cut, so it is dropped and the log has more.
		writeFileSync(path, `${"x".repeat(70 * 1024)}\nlast\n`);
		assert.deepEqual(readLogTail(path, 5), { lines: ["last"], more: true });
	});
});
