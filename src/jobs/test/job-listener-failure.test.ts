import { existsSync } from "node:fs";
import { join } from "node:path";
import { adoptJob } from "../adopted-jobs.ts";
import { type BackgroundJob, stopAllJobs, subscribeJobs } from "../background-jobs.ts";
import { startBashJob } from "../../../test/support/bash-jobs.ts";
import { holderPathFor } from "../log/job-log-holders.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";

void describe("a job listener that throws", () => {
	let unsubscribe: (() => void)[] = [];

	afterEach(async () => {
		for (const off of unsubscribe) off();
		unsubscribe = [];
		await stopAllJobs();
	});

	function listen() {
		let calls = 0;

		unsubscribe.push(
			subscribeJobs(() => {
				throw new Error("a job listener failed");
			}),
			subscribeJobs(() => {
				calls++;
			}),
		);

		return () => calls;
	}

	void it("neither fails a spawned job's start nor keeps its end from releasing its log's holder, and the next listener still runs", async () => {
		const calls = listen();
		const dir = createTestDir();
		let report!: (job: BackgroundJob) => void;

		const reported = new Promise<BackgroundJob>((resolve) => {
			report = resolve;
		});

		const job = startBashJob({
			command: "exit 3",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: (ended) => report(ended),
		});

		assert.equal(calls(), 1, "the listener after the failing one saw the admission");
		const ended = await reported;

		assert.deepEqual([ended.state, ended.exitCode], ["exited", 3]);
		assert.equal(calls(), 2, "the listener after the failing one saw the end");
		assert.equal(existsSync(holderPathFor(job.logPath)), false, "the log's holder is released");
	});

	void it("does not keep the session's end from seeing an adopted job stopped, nor its log's holder from being released", async () => {
		const calls = listen();
		const dir = createTestDir();

		const adopted = adoptJob({
			command: "work",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			abort: () => {},
			onEnd: () => {},
		});

		const stopping = stopAllJobs();
		const before = calls();

		adopted.settle({ exitCode: null });

		assert.deepEqual(await stopping, [], "the stop saw the job's end");
		assert.equal(adopted.job.state, "stopped");
		assert.equal(existsSync(holderPathFor(adopted.job.logPath)), false, "the holder is released");
		assert.ok(calls() > before, "the listener after the failing one saw the end");
	});
});
