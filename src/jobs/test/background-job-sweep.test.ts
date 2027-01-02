import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scheduleLeftoverJobSweep } from "../background-job-leftover-sweep.ts";
import { type JobRecord, jobRecordsDir, readJobRecords, writeJobRecord } from "../background-job-records.ts";
import { startBashJob } from "../../../test/support/bash-jobs.ts";
import { createSessionFolder, jobLogTempRoot } from "../log/job-log-folders.ts";
import { holderPathFor } from "../log/job-log-holders.ts";
import { readProcessStart } from "../../process/process-table.ts";
import { type JobSweepOptions, type JobSweepResult, sweepLeftoverJobs } from "../background-job-sweep.ts";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { eventually, isLive, LONG_COMMAND, psWithoutTimeLimit } from "../../../test/support/job-waits.ts";
import { endStartedJobs } from "../../../test/support/started-processes.ts";
import { CRASHED_PARENT, crashableParent } from "../../../test/support/crashable-job-parent.ts";
import { groupExists } from "../background-job-group.ts";

const DAY_MS = 24 * 60 * 60 * 1000;

interface Birth {
	pid: number;
	startedAt: number;
}

function group(command: string) {
	const child = spawn("/bin/bash", ["-c", command], { detached: true, stdio: "ignore" });

	assert.ok(child.pid !== undefined);
	const birth: Birth = { pid: child.pid, startedAt: Date.now() };
	const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));

	return { child, birth, exited };
}

function answeringGroup() {
	const dir = createTestDir();
	const ping = join(dir, "ping");
	const pong = join(dir, "pong");
	const started = group(`while :; do if [ -e '${ping}' ]; then : > '${pong}'; fi; sleep 0.05; done`);

	return {
		...started,
		async answers() {
			writeFileSync(ping, "");
			await eventually(() => existsSync(pong), `process ${started.birth.pid} to answer`);
		},
	};
}

async function goneBirth() {
	const ended = group("true");

	await ended.exited;

	return ended.birth;
}

function project() {
	const cwd = createTestDir();

	process.env.PI_SUBAGENT_CACHE_DIR = join(cwd, "artifact-root");
	process.env.PI_JOB_LOG_TEMP_ROOT = join(cwd, "job-logs");
	mkdirSync(process.env.PI_JOB_LOG_TEMP_ROOT, { mode: 0o700 });

	return cwd;
}

function recordOf(cwd: string, overrides: Partial<JobRecord>, dir = jobRecordsDir(cwd)) {
	const record: JobRecord = {
		version: 1,
		sessionId: "s-1",
		jobId: "j-0001",
		command: LONG_COMMAND,
		cwd,
		logPath: join(cwd, "j-0001.log"),
		job: { pid: 1, startedAt: 0 },
		owner: { pid: 1, startedAt: 0 },
		...overrides,
	};

	const path = writeJobRecord(dir, record);

	return { path, record };
}

function hold(logPath: string, jobGroup: Birth, starter: Birth = { pid: 1, startedAt: 0 }) {
	writeFileSync(holderPathFor(logPath), JSON.stringify({ version: 1, starter, group: jobGroup }));
}

function sweep(options: JobSweepOptions) {
	return sweepLeftoverJobs({ readProcessTable: psWithoutTimeLimit, ...options });
}

function emptyExceptLogs(result: JobSweepResult) {
	return result.stopped.length === 0 && result.ended.length === 0 && result.kept.length === 0;
}

void describe("background job sweep", () => {
	afterEach(async () => {
		await endStartedJobs();
	});

	void it("removes the record of a job that ended with its killed session", async (t) => {
		const cwd = project();
		const recordsDir = jobRecordsDir(cwd);
		const parent = await crashableParent(t, process.execPath, [CRASHED_PARENT, recordsDir, cwd]);
		const { pid, recordPath } = parent;

		await parent.crash();
		await eventually(() => !groupExists(pid), "the job to end with its session's process");
		assert.ok(existsSync(recordPath), "nobody is left to remove the record");
		const result = await sweep({ cwd });

		assert.deepEqual(
			result.ended.map((item) => ({ sessionId: item.sessionId, pid: item.pid })),
			[{ sessionId: "crashed-session", pid }],
		);
		assert.equal(existsSync(recordPath), false);
	});

	void it("removes the record of a job that ended while nobody watched", async () => {
		const cwd = project();
		const { path, record } = recordOf(cwd, { job: await goneBirth(), owner: await goneBirth() });
		const result = await sweep({ cwd });

		assert.deepEqual(
			result.ended.map((item) => item.jobId),
			[record.jobId],
		);
		assert.equal(existsSync(path), false);
	});

	void it("leaves the record of a job whose session's process runs, in silence", async () => {
		const cwd = project();
		const owner = group(LONG_COMMAND);
		const job = group(LONG_COMMAND);
		const { path } = recordOf(cwd, { job: job.birth, owner: owner.birth });
		const result = await sweep({ cwd });

		assert.ok(emptyExceptLogs(result), JSON.stringify(result));
		assert.equal(existsSync(path), true);
		assert.ok(isLive(job.birth.pid), "nothing was signaled");
	});

	void it("an owner pid listed with another start time is unproven: the record is kept and reported, nothing is signaled", async () => {
		const cwd = project();
		const other = answeringGroup();
		const job = answeringGroup();

		const { path } = recordOf(cwd, {
			job: job.birth,
			owner: { pid: other.birth.pid, startedAt: other.birth.startedAt - DAY_MS },
		});

		const result = await sweep({ cwd });

		assert.deepEqual(result.stopped, []);
		assert.equal(result.kept.length, 1);
		assert.match(
			result.kept[0].reason,
			new RegExp(
				`^the process ${other.birth.pid} that started job j-0001 in session s-1 is listed with another start time, so the sweep cannot tell whether that session is gone; if the job's processes are gone, delete the record$`,
			),
		);
		await job.answers();
		await other.answers();
		assert.ok(isLive(job.birth.pid), "a job whose session may still run is never signaled");
		assert.ok(isLive(other.birth.pid));
		assert.equal(existsSync(path), true);
	});

	void it("a process with the shell's pid but another birth is reported, never signaled", async () => {
		const cwd = project();
		const other = group(LONG_COMMAND);

		const { path } = recordOf(cwd, {
			job: { pid: other.birth.pid, startedAt: other.birth.startedAt - DAY_MS },
			owner: await goneBirth(),
		});

		const result = await sweep({ cwd });

		assert.deepEqual(result.stopped, []);
		assert.equal(result.kept.length, 1);
		assert.equal(result.kept[0].path, path);
		assert.match(
			result.kept[0].reason,
			/a process with pid \d+ runs, but it is not the shell of job j-0001 \(it started at another time\); if the job's processes are gone, delete the record/,
		);
		assert.ok(isLive(other.birth.pid));
		assert.equal(existsSync(path), true);
	});

	void it("a group whose shell is gone is reported as possible leftovers, never signaled", async () => {
		const cwd = project();
		const shell = group(`${LONG_COMMAND} & exit 0`);

		await shell.exited;
		const { path } = recordOf(cwd, { job: shell.birth, owner: await goneBirth() });
		const result = await sweep({ cwd });

		assert.deepEqual(result.stopped, []);
		assert.equal(result.kept.length, 1);
		assert.match(
			result.kept[0].reason,
			/^the shell of job j-0001 has ended, and its process group \d+ still holds 1 process \(\d+\) that may be the command's leftovers; check them with ps before stopping them by hand$/,
		);
		assert.equal(existsSync(path), true);
		const member = Number(/holds 1 process \((\d+)\)/.exec(result.kept[0].reason)?.[1]);

		assert.ok(isLive(member), "the possible leftover was not signaled");
	});

	void it("a record of this process is the registry's while it holds the job, and judged like any other once it does not", async () => {
		const cwd = project();
		const own = { pid: process.pid, startedAt: await readProcessStart(process.pid) };
		const recordsDir = jobRecordsDir(cwd);
		const dir = createTestDir();

		const held = startBashJob({
			command: LONG_COMMAND,
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: () => {},
			records: {
				write: (job) =>
					writeJobRecord(recordsDir, {
						version: 1,
						sessionId: "s-own",
						jobId: job.id,
						command: job.command,
						cwd: dir,
						logPath: job.logPath,
						job: { pid: job.pid ?? 0, startedAt: job.startedAt },
						owner: own,
					}),
				remove: () => {},
			},
		});

		const orphan = group(LONG_COMMAND);
		const { path: orphanRecord } = recordOf(cwd, { jobId: "j-0002", job: orphan.birth, owner: own });
		const result = await sweep({ cwd });

		assert.deepEqual(
			result.stopped.map((item) => item.jobId),
			["j-0002"],
			"the job of an earlier session in this process",
		);
		assert.equal(existsSync(orphanRecord), false);
		assert.ok(held.pid !== undefined && isLive(held.pid), "the registry's own job runs on");
		assert.equal(readJobRecords(recordsDir).length, 1, "its record stays");
	});

	void it("keeps every record when the process table cannot be read, and names the reason", async () => {
		const cwd = project();
		const job = group(LONG_COMMAND);
		const { path } = recordOf(cwd, { job: job.birth, owner: await goneBirth() });
		const result = await sweep({ cwd, readProcessTable: () => Promise.reject(new Error("ps: not found")) });

		assert.deepEqual(result.stopped, []);
		assert.equal(result.kept.length, 1);
		assert.match(result.kept[0].reason, /^the process table could not be read \(ps\): ps: not found$/);
		assert.ok(isLive(job.birth.pid));
		assert.equal(existsSync(path), true);
	});

	void it("stops another project's crashed leftover job, then removes that session's job log folder", async () => {
		const other = project();
		const cwd = createTestDir();
		const owner = await goneBirth();
		const job = group(LONG_COMMAND);

		const folder = createSessionFolder(jobLogTempRoot(), "01a22dc9", {
			version: 1,
			starter: owner,
			recordsDir: jobRecordsDir(other),
		});

		const logPath = join(folder, "j-0001.log");

		writeFileSync(logPath, "out\n");
		hold(logPath, job.birth, owner);
		const { path } = recordOf(other, { job: job.birth, owner, logPath });
		const result = await sweep({ cwd });

		assert.deepEqual(
			result.stopped.map((item) => [item.jobId, item.seenStopped]),
			[["j-0001", true]],
		);
		assert.equal(existsSync(path), false, "the other project's record is handled");
		assert.equal(existsSync(folder), false, "the folder goes once its job is proven stopped");
	});

	void it("never follows a job log folder to a records folder outside the cache folder", async () => {
		const cwd = project();
		const outside = join(createTestDir(), "history", "old-project", "background-jobs");
		const owner = await goneBirth();
		const job = group(LONG_COMMAND);

		const folder = createSessionFolder(jobLogTempRoot(), "01a22dc9", {
			version: 1,
			starter: owner,
			recordsDir: outside,
		});

		const logPath = join(folder, "j-0001.log");

		writeFileSync(logPath, "out\n");
		hold(logPath, job.birth, owner);
		const { path } = recordOf(cwd, { job: job.birth, owner, logPath }, outside);
		const result = await sweep({ cwd });

		assert.deepEqual(result.stopped, []);
		assert.ok(isLive(job.birth.pid), "the job is not stopped");
		assert.equal(existsSync(path), true, "the record outside the cache folder is not touched");
	});

	void it("stops a crashed leftover job whose records folder lies in another cache folder", async () => {
		const cwd = project();
		const otherCache = join(createTestDir(), "other-cache", "projects", "other-project", "background-jobs");
		const owner = await goneBirth();
		const job = group(LONG_COMMAND);

		const folder = createSessionFolder(jobLogTempRoot(), "01a22dc9", {
			version: 1,
			starter: owner,
			recordsDir: otherCache,
		});

		const logPath = join(folder, "j-0001.log");

		writeFileSync(logPath, "out\n");
		hold(logPath, job.birth, owner);
		const { path } = recordOf(cwd, { job: job.birth, owner, logPath }, otherCache);
		const result = await sweep({ cwd });

		assert.deepEqual(
			result.stopped.map((item) => item.jobId),
			["j-0001"],
		);
		assert.equal(existsSync(path), false, "the other cache's record is handled");
	});

	void it("keeps a record it cannot read, with the reason", async () => {
		const cwd = project();
		const path = join(jobRecordsDir(cwd), "s-j-0000.json");

		mkdirSync(jobRecordsDir(cwd), { recursive: true });
		writeFileSync(path, "{ not json");
		const result = await sweep({ cwd });

		assert.equal(result.kept.length, 1);
		assert.match(result.kept[0].reason, /^the record could not be read: /);
	});

	void it("prunes the oldest job logs until all of them fit in 256 MiB, keeping every log that a holder guards", async () => {
		const cwd = project();
		const artifacts = jobLogTempRoot();

		const logs = ["recorded", "stale"].map((name, index) => {
			const dir = join(artifacts, name);
			const hoursAgo = (Date.now() - (2 - index) * 60 * 60 * 1000) / 1000;

			mkdirSync(dir, { recursive: true });
			const path = join(dir, "j-0001.log");

			writeFileSync(path, "");
			truncateSync(path, 200 * 1024 * 1024);
			utimesSync(path, hoursAgo, hoursAgo);

			return path;
		});

		hold(logs[0], group(LONG_COMMAND).birth);
		const result = await sweep({ cwd });

		assert.deepEqual(result.prunedLogs, [logs[1]]);
		assert.equal(existsSync(logs[0]), true, "a held log stays");
	});

	void it("leaves the job of a session whose process was started by a wrapper that exec'd it late", async (t) => {
		const cwd = project();
		const recordsDir = jobRecordsDir(cwd);

		const { pid } = await crashableParent(t, "/bin/bash", [
			"-c",
			'sleep 6; exec "$@"',
			"bash",
			process.execPath,
			CRASHED_PARENT,
			recordsDir,
			cwd,
		]);

		const result = await sweep({ cwd });

		assert.ok(emptyExceptLogs(result), JSON.stringify(result));
		assert.ok(isLive(pid), "the job of a live session runs on");
		assert.equal(readJobRecords(recordsDir).length, 1);
	});

	void it("protects the log of a job admitted while the sweep was reading the process table", async () => {
		const cwd = project();
		const recordsDir = jobRecordsDir(cwd);
		const artifacts = jobLogTempRoot();
		const owner = group(LONG_COMMAND);
		const twoDaysAgo = (Date.now() - 2 * DAY_MS) / 1000;

		const fillers = [1, 2, 3, 4].map((index) => {
			const dir = join(artifacts, `filler-${index}`);

			mkdirSync(dir, { recursive: true });
			const path = join(dir, "j-0001.log");

			writeFileSync(path, "");
			truncateSync(path, 65 * 1024 * 1024);
			utimesSync(path, twoDaysAgo, twoDaysAgo);
			const job = group(LONG_COMMAND).birth;

			hold(path, job);
			recordOf(cwd, {
				jobId: `j-000${index}`,
				sessionId: `filler-${index}`,
				job,
				owner: owner.birth,
				logPath: path,
			});

			return path;
		});

		let admitted: { logPath: string; pid: number } | undefined;
		const ownStart = await readProcessStart(process.pid);

		const result = await sweep({
			cwd,
			readProcessTable: async (args) => {
				const dir = createTestDir();

				mkdirSync(join(artifacts, "this-session"), { recursive: true });

				const job = startBashJob({
					command: LONG_COMMAND,
					cwd: dir,
					logPathFor: (id) => join(artifacts, "this-session", `${id}.log`),
					onEnd: () => {},
					records: {
						write: (started) =>
							writeJobRecord(recordsDir, {
								version: 1,
								sessionId: "this-session",
								jobId: started.id,
								command: started.command,
								cwd: dir,
								logPath: started.logPath,
								job: { pid: started.pid ?? 0, startedAt: started.startedAt },
								owner: { pid: process.pid, startedAt: ownStart },
							}),
						remove: () => {},
					},
				});

				utimesSync(job.logPath, twoDaysAgo, twoDaysAgo);
				admitted = { logPath: job.logPath, pid: job.pid ?? 0 };

				return psWithoutTimeLimit(args);
			},
		});

		assert.ok(admitted, "the job was admitted during the listing");
		assert.equal(existsSync(admitted.logPath), true, "the admitted job's log stays");
		assert.deepEqual(result.prunedLogs, [], "nothing else was prunable");
		assert.ok(fillers.every((path) => existsSync(path)));
	});

	void it("a clock stepped after the start makes both births unprovable: the job is reported, never signaled", async (t) => {
		const cwd = project();
		const owner = group(LONG_COMMAND);
		const job = group(LONG_COMMAND);

		const { path } = recordOf(cwd, {
			job: { pid: job.birth.pid, startedAt: await readProcessStart(job.birth.pid) },
			owner: { pid: owner.birth.pid, startedAt: await readProcessStart(owner.birth.pid) },
		});

		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
		const result = await sweep({ cwd });
		t.mock.timers.reset();

		assert.deepEqual(result.stopped, []);
		assert.equal(result.kept.length, 1);
		assert.match(
			result.kept[0].reason,
			/is listed with another start time, so the sweep cannot tell whether that session is gone/,
		);

		assert.ok(isLive(job.birth.pid), "nothing was signaled");
		assert.equal(existsSync(path), true);
	});

	void it("the scheduler sweeps after the session start and writes its result to the trace log only, and never for a child session", async (t) => {
		const cwd = project();
		const trace = join(cwd, "trace.jsonl");
		const { path } = recordOf(cwd, { job: await goneBirth(), owner: await goneBirth() });

		process.env.PI_SUBAGENT_TRACE_LOG = trace;
		t.after(() => {
			delete process.env.PI_SUBAGENT_TRACE_LOG;
		});
		const sweeps = () => (existsSync(trace) ? readFileSync(trace, "utf8").trim().split("\n") : []);

		scheduleLeftoverJobSweep({ cwd });
		assert.ok(existsSync(path), "nothing runs on the startup path");
		await eventually(() => sweeps().length === 1, "the sweep's trace");
		assert.match(sweeps()[0], /"event":"background-job\.sweep",.*"ended":\[\{"jobId":"j-0001"/);
		recordOf(cwd, { jobId: "j-0002", job: await goneBirth(), owner: await goneBirth() });
		process.env.PI_SUBAGENT_SESSION = "child";
		scheduleLeftoverJobSweep({ cwd });
		delete process.env.PI_SUBAGENT_SESSION;
		scheduleLeftoverJobSweep({ cwd });
		await eventually(() => sweeps().length === 2, "the parent session's later sweep");
		assert.match(sweeps()[1], /"ended":\[\{"jobId":"j-0002"/, "the child's sweep did not come first");
	});
});
