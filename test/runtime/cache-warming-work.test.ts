import assert from "node:assert/strict";
import { test } from "node:test";
import { outstandingWork } from "../../src/runtime/outstanding-work.ts";
import type { RunningSubagent } from "../../src/types.ts";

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

test("running-delegation observers coexist with reporting and exclude pending reports", () => {
	outstandingWork.running.clear();
	outstandingWork.reset();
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
		outstandingWork.delivery("first", () => {});
		assert.equal(outstandingWork.count, 2);
		assert.equal(outstandingWork.delegatedRunningCount, 1);
		outstandingWork.running.delete("second");
		outstandingWork.delivery("second", () => {});
		assert.equal(outstandingWork.count, 2, "reports still belong to reporting");
		assert.deepEqual(counts, [1, 2, 1, 0]);
	} finally {
		unsubscribeRunning();
		unsubscribeReporter();
		outstandingWork.running.clear();
		outstandingWork.reset();
	}
});

test("cancelled work notifies immediately, and replaced children detach their old abort listeners", () => {
	outstandingWork.running.clear();
	const counts: number[] = [];
	const unsubscribe = outstandingWork.subscribeRunning(() =>
		counts.push(outstandingWork.delegatedRunningCount),
	);
	try {
		const old = child("resume");
		const resumed = child("resume");
		outstandingWork.running.set(old.id, old);
		outstandingWork.running.set(resumed.id, resumed);
		old.abortController?.abort();
		assert.deepEqual(
			counts,
			[1, 1],
			"an old generation cannot cancel resumed work",
		);
		resumed.abortController?.abort();
		resumed.abortController?.abort();
		assert.deepEqual(counts, [1, 1, 0]);
		outstandingWork.running.delete(resumed.id);
		const cleared = child("cleared");
		outstandingWork.running.set(cleared.id, cleared);
		outstandingWork.running.clear();
		const beforeAbort = counts.length;
		cleared.abortController?.abort();
		assert.equal(
			counts.length,
			beforeAbort,
			"clear releases abort subscriptions",
		);
	} finally {
		unsubscribe();
		outstandingWork.running.clear();
	}
});

test("only owned detached work qualifies, without enabling reporting bookkeeping", () => {
	outstandingWork.running.clear();
	outstandingWork.reset();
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
		outstandingWork.delivery("report", () => {});
		assert.equal(
			outstandingWork.count,
			0,
			"warming observers must not retain reports without a reporter",
		);
	} finally {
		unsubscribe();
		outstandingWork.running.clear();
		outstandingWork.reset();
	}
});

test("a launch's later watcher attachment is observed without reviving removed work", () => {
	outstandingWork.running.clear();
	const running = child("launch");
	running.abortController = undefined;
	const counts: number[] = [];
	const unsubscribe = outstandingWork.subscribeRunning(() =>
		counts.push(outstandingWork.delegatedRunningCount),
	);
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
