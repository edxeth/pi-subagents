import { closeSync, readFileSync, statSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import {
	cutLog,
	LOG_CUT_MARKER_PREFIX,
	LOG_SIZE_POLL_MS,
	openNewLog,
	readLogEnd,
	readLogTail,
	watchLogSize,
} from "../background-job-log.ts";
import { stopAllJobs } from "../../background-jobs.ts";
import { startBashJob } from "../../../../test/support/bash-jobs.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";

void describe("background job log", () => {
	void it("creates the log once: a second creation of the same path is refused", () => {
		const path = join(createTestDir(), "job.log");
		const fd = openNewLog(path);

		assert.ok(fd !== undefined, "a new log opens");
		closeSync(fd);
		assert.equal(openNewLog(path), undefined, "an existing log is never reused");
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
			writeSync(fd, "later output\n");
			assert.equal(readFileSync(path, "utf8"), `${marker}later output\n`);
			assert.equal(statSync(path).size, marker.length + "later output\n".length, "no hole before the new output");
		} finally {
			closeSync(fd);
		}
	});

	void it("the watcher cuts the log each time it passes the limit while the writer lives, then stops with the writer", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const path = join(createTestDir(), "job.log");
		const fd = openNewLog(path);

		assert.ok(fd !== undefined);
		const cuts: number[] = [];
		let alive = true;

		const stop = watchLogSize(path, { limitBytes: 1024, isWriterAlive: () => alive, onCut: (cut) => cuts.push(cut) });

		try {
			writeSync(fd, "x".repeat(2048));
			t.mock.timers.tick(LOG_SIZE_POLL_MS);
			assert.deepEqual(cuts, [1], "the first poll past the limit cuts");
			assert.ok(statSync(path).size < 1024, "the log is below the limit after the cut");
			writeSync(fd, "y".repeat(2048));
			t.mock.timers.tick(LOG_SIZE_POLL_MS);
			assert.deepEqual(cuts, [1, 2]);
			assert.match(readFileSync(path, "utf8"), /\(cut 2\)\n$/);
			writeSync(fd, "z".repeat(1024 - statSync(path).size));
			t.mock.timers.tick(LOG_SIZE_POLL_MS * 3);
			assert.equal(cuts.length, 2);
			alive = false;
			writeSync(fd, "w".repeat(4096));
			t.mock.timers.tick(LOG_SIZE_POLL_MS * 3);
			assert.equal(cuts.length, 2, "nothing is cut once the writer is gone");
		} finally {
			stop();
			closeSync(fd);
		}
	});

	void it("cuts nothing once the watch is stopped, though the writer lives on", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const path = join(createTestDir(), "job.log");
		const cuts: number[] = [];

		writeFileSync(path, "");
		const stop = watchLogSize(path, { limitBytes: 1, isWriterAlive: () => true, onCut: (cut) => cuts.push(cut) });

		t.mock.timers.tick(LOG_SIZE_POLL_MS);
		writeFileSync(path, "later output\n");
		stop();
		t.mock.timers.tick(LOG_SIZE_POLL_MS * 3);
		assert.deepEqual(cuts, []);
	});

	void it("a watch whose log is missing ends by itself: a file that takes the name later is not cut", (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const path = join(createTestDir(), "missing.log");
		const cuts: number[] = [];

		const stop = watchLogSize(path, { limitBytes: 1, isWriterAlive: () => true, onCut: (cut) => cuts.push(cut) });

		t.mock.timers.tick(LOG_SIZE_POLL_MS);
		writeFileSync(path, "late output\n");
		t.mock.timers.tick(LOG_SIZE_POLL_MS * 3);
		stop();
		assert.deepEqual(cuts, []);
	});

	void it("a job's log is cut once it passes 64 MiB, and not before", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const cwd = createTestDir();

		const job = startBashJob({
			command: "sleep 30",
			cwd,
			logPathFor: (id) => join(cwd, `${id}.log`),
			onEnd: () => {},
		});

		try {
			truncateSync(job.logPath, 64 * 1024 * 1024);
			t.mock.timers.tick(100);
			assert.equal(job.logCuts, 0);
			truncateSync(job.logPath, 64 * 1024 * 1024 + 1);
			t.mock.timers.tick(100);
			assert.equal(job.logCuts, 1);
			assert.ok(statSync(job.logPath).size < 1024);
		} finally {
			t.mock.timers.reset();
			await stopAllJobs();
		}
	});

	void it("readLogEnd says whether earlier text was dropped, also for a short log that starts with the cut mark (live status finding 6)", () => {
		const dir = createTestDir();
		const long = join(dir, "long.log");
		const short = join(dir, "short.log");
		writeFileSync(long, "line of output\n".repeat(400));
		writeFileSync(short, "… a log that starts with an ellipsis\n");

		assert.equal(readLogEnd(long, 2048, false)?.cut, true);
		assert.deepEqual(readLogEnd(short, 2048, false), { text: "… a log that starts with an ellipsis\n", cut: false });
	});

	void it("readLogTail returns the last lines and whether the log has more before them", () => {
		const dir = createTestDir();
		const path = join(dir, "tail.log");

		writeFileSync(path, "one\ntwo\nthree\n");
		assert.deepEqual(readLogTail(path, 2), { lines: ["two", "three"], more: true });
		assert.deepEqual(readLogTail(path, 10), { lines: ["one", "two", "three"], more: false });
		writeFileSync(path, "");
		assert.deepEqual(readLogTail(path, 2), { lines: [], more: false });
		assert.deepEqual(readLogTail(join(dir, "missing.log"), 2), { lines: [], more: false, gone: true });
		writeFileSync(path, `${"x".repeat(70 * 1024)}\nlast\n`);
		assert.deepEqual(readLogTail(path, 5), { lines: ["last"], more: true });
	});
});
