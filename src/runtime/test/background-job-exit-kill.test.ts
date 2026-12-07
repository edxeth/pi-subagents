import { execFile, spawnSync } from "node:child_process";
import { join } from "node:path";
import { adoptJob } from "../adopted-jobs.ts";
import { killProvenShellGroups } from "../background-job-exit-kill.ts";
import { startJob, stopAllJobs } from "../background-jobs.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../../../test/support/index.ts";

const WAIT_MS = 5000;

const FIXTURE = join(
	import.meta.dirname,
	"..",
	"..",
	"..",
	"test",
	"support",
	"background-jobs-exit-without-session-end.ts",
);

function isLive(pid: number) {
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

function runFixture(how: "exit" | "throw" | "leftover") {
	const dir = createTestDir();

	return new Promise<{ shell: number; grandchild: number }>((resolve, reject) => {
		execFile(process.execPath, [FIXTURE, dir, how], { encoding: "utf8", timeout: WAIT_MS * 4 }, (_error, stdout) => {
			const match = /shell (\d+) grandchild (\d+)/.exec(stdout);

			if (match) resolve({ shell: Number(match[1]), grandchild: Number(match[2]) });
			else reject(new Error(`the fixture printed no pids: ${stdout}`));
		});
	});
}

function exitHandlerInstalled() {
	const handler = globalThis.piSubagentsJobExitKillV1?.handler;

	return handler !== undefined && process.listeners("exit").includes(handler);
}

void describe("running jobs at a process exit without a session end", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	for (const how of ["exit", "throw"] as const) {
		void it(`kills the process group of a job whose shell still runs when the process ends by ${how === "exit" ? "process.exit" : "an uncaught error"}`, async () => {
			const { shell, grandchild } = await runFixture(how);

			await waitUntil(() => !isLive(shell) && !isLive(grandchild), "the job's group to be gone", WAIT_MS);
		});
	}

	void it("leaves what a job whose shell already exited left running: those processes are the command's own", async () => {
		const { shell, grandchild } = await runFixture("leftover");

		try {
			assert.equal(isLive(shell), false);
			assert.equal(isLive(grandchild), true, "the leftover was not signaled");
		} finally {
			spawnSync("kill", ["-KILL", String(grandchild)]);
		}
	});

	void it("signals no group whose shell libuv already reaped, though Node has not yet reported its exit", async () => {
		const dir = createTestDir();

		const stdout = await new Promise<string>((resolve) => {
			execFile(process.execPath, [FIXTURE, dir, "reaped"], { encoding: "utf8", timeout: WAIT_MS * 4 }, (_error, out) =>
				resolve(out),
			);
		});

		const match = /grandchildren (\d+) (\d+)/.exec(stdout);

		assert.ok(match, `the fixture printed no pids: ${stdout}`);
		const grandchildren = [Number(match[1]), Number(match[2])];

		try {
			assert.deepEqual(
				grandchildren.map((pid) => isLive(pid)),
				[true, true],
				"what each exited shell left running is the command's own",
			);
		} finally {
			for (const pid of grandchildren) spawnSync("kill", ["-KILL", String(pid)]);
		}
	});

	void it("signals a running job's group only when ps lists its shell with the recorded start in it", async () => {
		const dir = createTestDir();

		const job = startJob({
			command: "sleep 30",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: () => {},
		});

		const { pid } = job;

		assert.ok(pid !== undefined);
		killProvenShellGroups(() => undefined);
		assert.equal(isLive(pid), true, "an unreadable process table proves nothing");
		killProvenShellGroups(() => `${pid} ${pid} 10-00:00:00 S\n`);
		assert.equal(isLive(pid), true, "a shell pid listed with another start is unproven");
		killProvenShellGroups(() => `${pid} 1 00:01 S\n`);
		assert.equal(isLive(pid), true, "a shell pid listed in another group is unproven");
		killProvenShellGroups();
		await waitUntil(() => !isLive(pid), "the proven group's end", WAIT_MS);
	});

	void it("installs one exit handler only while a spawned job's shell runs, and never for an adopted job", async () => {
		const dir = createTestDir();

		const adopted = adoptJob({
			command: "sleep 30",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}-adopted.log`),
			abort: () => {},
			onEnd: () => {},
		});

		assert.equal(exitHandlerInstalled(), false, "an adopted job has no shell of this process");
		const before = process.listenerCount("exit");

		const jobs = [1, 2].map(() =>
			startJob({ command: "sleep 30", cwd: dir, logPathFor: (id) => join(dir, `${id}.log`), onEnd: () => {} }),
		);

		assert.equal(exitHandlerInstalled(), true);
		assert.equal(process.listenerCount("exit"), before + 1, "one handler for every job");
		const [first] = jobs;

		assert.ok(first?.pid !== undefined);
		process.kill(first.pid, "SIGKILL");
		await waitUntil(() => first.state !== "running", "the first job's end", WAIT_MS);
		assert.equal(exitHandlerInstalled(), true, "another job's shell still runs");
		adopted.settle({ exitCode: 0 });
		await stopAllJobs();
		assert.equal(exitHandlerInstalled(), false, "no job runs");
		assert.equal(process.listenerCount("exit"), before);
	});
});
