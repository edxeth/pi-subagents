import { existsSync } from "node:fs";
import { join } from "node:path";
import { adoptJob } from "../adopted-jobs.ts";
import { type BackgroundJob, stopAllJobs, subscribeJobs } from "../background-jobs.ts";
import { startBashJob } from "../../../test/support/bash-jobs.ts";
import { holderPathFor } from "../log/job-log-holders.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";

const WAIT_MS = 5000;

function endedOf(job: BackgroundJob) {
	const ended = globalThis.piSubagentsBackgroundJobsV1?.entries.get(job.id)?.ended;

	assert.ok(ended, `job ${job.id} is registered`);

	return Promise.race([
		ended,
		new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error("the job never settled")), WAIT_MS)),
	]);
}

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

	void it("neither fails a spawned job's start nor keeps its end from settling, and the next listener still runs", async () => {
		const calls = listen();
		const dir = createTestDir();
		const ends: string[] = [];

		const job = startBashJob({
			command: "exit 3",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: (ended) => ends.push(ended.state),
		});

		assert.ok(calls() >= 1, "the listener after the failing one saw the admission");
		const ended = await endedOf(job);

		assert.equal(ended.exitCode, 3);
		assert.deepEqual(ends, ["exited"]);
	});

	void it("does not keep an adopted job's settlement from resolving its end and releasing its log's holder", async () => {
		const calls = listen();
		const dir = createTestDir();

		const adopted = adoptJob({
			command: "work",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			abort: () => {},
			onEnd: () => {},
		});

		const before = calls();

		adopted.settle({ exitCode: 0 });
		const ended = await endedOf(adopted.job);

		assert.equal(ended.state, "exited");
		assert.equal(existsSync(holderPathFor(adopted.job.logPath)), false, "the holder is released");
		assert.ok(calls() > before, "the listener after the failing one saw the end");
	});
});
