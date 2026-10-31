import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { findJob, startJob, stopAllJobs, stopJob } from "../../src/runtime/background-jobs.ts";
import { cacheWarmingWork } from "../../src/runtime/cache-warming-work.ts";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { createTestDir, waitUntil } from "../support/index.ts";

/** Long enough for a job's end on a loaded machine. */
const WAIT_MS = 5000;

function child(id: string): RunningSubagent {
	return {
		id,
		name: id,
		task: "test",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		async: true,
		sessionFile: "child.jsonl",
		startTime: 0,
		abortController: new AbortController(),
	};
}

void test("running-delegation observers coexist with reporting and track terminalizing children", () => {
	outstandingWork.running.clear();
	let reports = 0;
	const counts: number[] = [];

	const unsubscribeReporter = outstandingWork.subscribe(() => {
		reports++;
	});

	const unsubscribeRunning = outstandingWork.subscribeRunning(() => {
		counts.push(outstandingWork.delegatedRunningCount);
	});

	try {
		outstandingWork.running.set("first", child("first"));
		outstandingWork.running.set("second", child("second"));
		assert.deepEqual(counts, [1, 2]);
		assert.equal(reports, 2, "the new observer must not replace the reporter");
		outstandingWork.running.delete("first");
		assert.equal(outstandingWork.count, 1, "only still-running children count");
		assert.equal(outstandingWork.delegatedRunningCount, 1);
		outstandingWork.running.delete("second");
		assert.equal(outstandingWork.count, 0, "a terminalized child is not work");
		assert.deepEqual(counts, [1, 2, 1, 0]);
	} finally {
		unsubscribeRunning();
		unsubscribeReporter();
		outstandingWork.running.clear();
	}
});

void test("cancelled work notifies immediately, and replaced children detach their old abort listeners", () => {
	outstandingWork.running.clear();
	const counts: number[] = [];

	const unsubscribe = outstandingWork.subscribeRunning(() => counts.push(outstandingWork.delegatedRunningCount));

	try {
		const old = child("resume");
		const resumed = child("resume");
		outstandingWork.running.set(old.id, old);
		outstandingWork.running.set(resumed.id, resumed);
		old.abortController?.abort();
		assert.deepEqual(counts, [1, 1], "an old generation cannot cancel resumed work");
		resumed.abortController?.abort();
		resumed.abortController?.abort();
		assert.deepEqual(counts, [1, 1, 0]);
		outstandingWork.running.delete(resumed.id);
		const cleared = child("cleared");
		outstandingWork.running.set(cleared.id, cleared);
		outstandingWork.running.clear();
		const beforeAbort = counts.length;
		cleared.abortController?.abort();
		assert.equal(counts.length, beforeAbort, "clear releases abort subscriptions");
	} finally {
		unsubscribe();
		outstandingWork.running.clear();
	}
});

void test("only owned detached work qualifies for cache warming", () => {
	outstandingWork.running.clear();
	const unsubscribe = outstandingWork.subscribeRunning(() => {});

	try {
		outstandingWork.running.set("foreign", {
			...child("foreign"),
			verifiedRunCancelDenied: true,
		});
		outstandingWork.running.set("sync", { ...child("sync"), async: false });
		outstandingWork.running.set("blocking", {
			...child("blocking"),
			blocking: true,
		});
		outstandingWork.running.set("wait", {
			...child("wait"),
			deliveryState: "awaited",
		});
		outstandingWork.running.set("detached", {
			...child("detached"),
			allowSteerDelivery: false,
		});
		outstandingWork.running.set("timeout", {
			...child("timeout"),
			timeoutExpiry: { kind: "timeout", seconds: 1 },
		});
		assert.equal(outstandingWork.delegatedRunningCount, 0);
		outstandingWork.running.set("adopted", {
			...child("adopted"),
			verifiedRunCancelDenied: false,
		});
		assert.equal(outstandingWork.delegatedRunningCount, 1);
		outstandingWork.running.clear();
		assert.equal(outstandingWork.count, 0, "cleared running work leaves nothing outstanding");
	} finally {
		unsubscribe();
		outstandingWork.running.clear();
	}
});

void test("a launch's later watcher attachment is observed without reviving removed work", () => {
	outstandingWork.running.clear();
	const running = child("launch");
	running.abortController = undefined;
	const counts: number[] = [];

	const unsubscribe = outstandingWork.subscribeRunning(() => counts.push(outstandingWork.delegatedRunningCount));

	try {
		outstandingWork.running.set(running.id, running);
		running.abortController = new AbortController();
		outstandingWork.watchCancellation(running);
		running.abortController.abort();
		assert.deepEqual(counts, [1, 0]);
		outstandingWork.running.delete(running.id);
		running.abortController = new AbortController();
		outstandingWork.watchCancellation(running);
		const beforeAbort = counts.length;
		running.abortController.abort();
		assert.equal(counts.length, beforeAbort);
		assert.equal(outstandingWork.running.size, 0);
	} finally {
		unsubscribe();
		outstandingWork.running.clear();
	}
});

void test("a running background job is work a settled parent's cache is kept warm for, until it ends", async () => {
	outstandingWork.running.clear();
	const dir = createTestDir();
	const counts: number[] = [];
	const unsubscribe = cacheWarmingWork.subscribeRunning(() => counts.push(cacheWarmingWork.delegatedRunningCount));

	try {
		const job = startJob({
			command: "sleep 30",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: () => {},
		});

		assert.equal(cacheWarmingWork.delegatedRunningCount, 1, "the job counts while it runs");
		stopJob(job.id);
		await waitUntil(() => findJob(job.id)?.state !== "running", "the job's end", WAIT_MS);
		assert.equal(cacheWarmingWork.delegatedRunningCount, 0, "an ended job is not work");
		assert.equal(counts[0], 1, "the start notifies");
		assert.equal(counts.at(-1), 0, "the end notifies");
	} finally {
		unsubscribe();
		await stopAllJobs();
	}
});
