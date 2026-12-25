import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scheduleLeftoverJobSweep } from "../background-job-leftover-sweep.ts";
import { type JobRecord, jobRecordsDir, readJobRecords, writeJobRecord } from "../background-job-records.ts";
import { stopAllJobs } from "../background-jobs.ts";
import { startBashJob } from "../../../test/support/bash-jobs.ts";
import { createSessionFolder, jobLogTempRoot } from "../log/job-log-folders.ts";
import { holderPathFor } from "../log/job-log-holders.ts";
import { readProcessStart, readProcessTableWithPs } from "../../process/process-table.ts";
import {
	formatJobSweepNotice,
	isEmptyJobSweepNotice,
	type JobSweepNotice,
	sweepLeftoverJobs,
} from "../background-job-sweep.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";

const WAIT_MS = 5000;

const DAY_MS = 24 * 60 * 60 * 1000;

interface Birth {
	pid: number;
	startedAt: number;
}

function isLive(pid: number) {
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

const groups = new Set<number>();

function killGroups() {
	for (const pid of groups) {
		try {
			process.kill(-pid, "SIGKILL");
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
		}
	}

	groups.clear();
}

function group(command: string) {
	const child = spawn("/bin/bash", ["-c", command], { detached: true, stdio: "ignore" });

	assert.ok(child.pid !== undefined);
	groups.add(child.pid);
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
			await waitUntil(() => existsSync(pong), `process ${started.birth.pid} to answer`, WAIT_MS);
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
		command: "sleep 30",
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

function emptyExceptLogs(notice: JobSweepNotice) {
	return notice.stopped.length === 0 && notice.ended.length === 0 && notice.kept.length === 0;
}

void describe("background job sweep", () => {
	afterEach(async () => {
		killGroups();
		await stopAllJobs();
	});

	void it("stops the job of a session whose process was killed, and removes its record", async () => {
		const cwd = project();
		const recordsDir = jobRecordsDir(cwd);
		const fixture = join(import.meta.dirname, "..", "..", "..", "test", "support", "background-jobs-crashed-parent.ts");
		const parent = spawn(process.execPath, [fixture, recordsDir, cwd], { stdio: ["ignore", "pipe", "pipe"] });
		let output = "";

		parent.stdout.setEncoding("utf8");
		parent.stdout.on("data", (chunk: string) => {
			output += chunk;
		});
		await waitUntil(() => /^job \d+ /m.test(output), "the fixture's job", WAIT_MS);
		const [, pidText, recordPath] = /^job (\d+) (\S+)/m.exec(output) ?? [];
		const pid = Number(pidText);

		groups.add(pid);
		assert.ok(pid > 0 && existsSync(recordPath), output);
		const records = readJobRecords(recordsDir);

		assert.equal(records.length, 1);
		assert.ok("record" in records[0]);
		const { jobId } = records[0].record;
		const parentExit = new Promise<void>((resolve) => parent.once("exit", () => resolve()));

		parent.kill("SIGKILL");
		await parentExit;
		assert.ok(isLive(pid), "the job outlived its parent");
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(
			notice.stopped.map((item) => ({
				jobId: item.jobId,
				sessionId: item.sessionId,
				pid: item.pid,
				seenStopped: item.seenStopped,
			})),
			[{ jobId, sessionId: "crashed-session", pid, seenStopped: true }],
		);
		assert.equal(isLive(pid), false, "the job was stopped");
		assert.equal(existsSync(recordPath), false, "the record is gone with the job");
		assert.match(
			formatJobSweepNotice(notice),
			/^Stopped background job j-[0-9a-f]{4} of session crashed-session \(pid \d+\), left running when that session's process ended: sleep 30\. Log: /,
		);
	});

	void it("removes the record of a job that ended while nobody watched", async () => {
		const cwd = project();
		const { path, record } = recordOf(cwd, { job: await goneBirth(), owner: await goneBirth() });
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(
			notice.ended.map((item) => item.jobId),
			[record.jobId],
		);
		assert.equal(existsSync(path), false);
		assert.match(
			formatJobSweepNotice(notice),
			/^Background job j-0001 of session s-1 has ended, and nothing it ran is left; its record is removed\. Log: /,
		);
	});

	void it("leaves the record of a job whose session's process runs, in silence", async () => {
		const cwd = project();
		const owner = group("sleep 30");
		const job = group("sleep 30");
		const { path } = recordOf(cwd, { job: job.birth, owner: owner.birth });
		const notice = await sweepLeftoverJobs({ cwd });

		assert.ok(emptyExceptLogs(notice), JSON.stringify(notice));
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

		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(notice.stopped, []);
		assert.equal(notice.kept.length, 1);
		assert.match(
			notice.kept[0].reason,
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
		const other = group("sleep 30");

		const { path } = recordOf(cwd, {
			job: { pid: other.birth.pid, startedAt: other.birth.startedAt - DAY_MS },
			owner: await goneBirth(),
		});

		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(notice.stopped, []);
		assert.equal(notice.kept.length, 1);
		assert.equal(notice.kept[0].path, path);
		assert.match(
			notice.kept[0].reason,
			/a process with pid \d+ runs, but it is not the shell of job j-0001 \(it started at another time\); if the job's processes are gone, delete the record/,
		);
		assert.ok(isLive(other.birth.pid));
		assert.equal(existsSync(path), true);
	});

	void it("a group whose shell is gone is reported as possible leftovers, never signaled", async () => {
		const cwd = project();
		const shell = group("sleep 30 & exit 0");

		await shell.exited;
		const { path } = recordOf(cwd, { job: shell.birth, owner: await goneBirth() });
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(notice.stopped, []);
		assert.equal(notice.kept.length, 1);
		assert.match(
			notice.kept[0].reason,
			/^the shell of job j-0001 \(sleep 30\) has ended, and its process group \d+ still holds 1 process \(\d+\) that may be the command's leftovers; check them with ps before stopping them by hand$/,
		);
		assert.equal(existsSync(path), true);
		const member = Number(/holds 1 process \((\d+)\)/.exec(notice.kept[0].reason)?.[1]);

		assert.ok(isLive(member), "the possible leftover was not signaled");
	});

	void it("a record of this process is the registry's while it holds the job, and judged like any other once it does not", async () => {
		const cwd = project();
		const own = { pid: process.pid, startedAt: await readProcessStart(process.pid) };
		const recordsDir = jobRecordsDir(cwd);
		const dir = createTestDir();

		const held = startBashJob({
			command: "sleep 30",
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

		const orphan = group("sleep 30");
		const { path: orphanRecord } = recordOf(cwd, { jobId: "j-0002", job: orphan.birth, owner: own });
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(
			notice.stopped.map((item) => item.jobId),
			["j-0002"],
			"the job of an earlier session in this process",
		);
		assert.equal(existsSync(orphanRecord), false);
		assert.ok(held.pid !== undefined && isLive(held.pid), "the registry's own job runs on");
		assert.equal(readJobRecords(recordsDir).length, 1, "its record stays");
	});

	void it("keeps every record when the process table cannot be read, and names the reason", async () => {
		const cwd = project();
		const job = group("sleep 30");
		const { path } = recordOf(cwd, { job: job.birth, owner: await goneBirth() });
		const notice = await sweepLeftoverJobs({ cwd, readProcessTable: () => Promise.reject(new Error("ps: not found")) });

		assert.deepEqual(notice.stopped, []);
		assert.equal(notice.kept.length, 1);
		assert.match(notice.kept[0].reason, /^the process table could not be read \(ps\): ps: not found$/);
		assert.ok(isLive(job.birth.pid));
		assert.equal(existsSync(path), true);
	});

	void it("stops another project's crashed leftover job, then removes that session's job log folder", async () => {
		const other = project();
		const cwd = createTestDir();
		const owner = await goneBirth();
		const job = group("sleep 30");

		const folder = createSessionFolder(jobLogTempRoot(), "01a22dc9", {
			version: 1,
			starter: owner,
			recordsDir: jobRecordsDir(other),
		});

		const logPath = join(folder, "j-0001.log");

		writeFileSync(logPath, "out\n");
		hold(logPath, job.birth, owner);
		const { path } = recordOf(other, { job: job.birth, owner, logPath });
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(
			notice.stopped.map((item) => [item.jobId, item.seenStopped]),
			[["j-0001", true]],
		);
		assert.equal(existsSync(path), false, "the other project's record is handled");
		assert.equal(existsSync(folder), false, "the folder goes once its job is proven stopped");
	});

	void it("never follows a job log folder to a records folder outside the cache folder", async () => {
		const cwd = project();
		const outside = join(createTestDir(), "history", "old-project", "background-jobs");
		const owner = await goneBirth();
		const job = group("sleep 30");

		const folder = createSessionFolder(jobLogTempRoot(), "01a22dc9", {
			version: 1,
			starter: owner,
			recordsDir: outside,
		});

		const logPath = join(folder, "j-0001.log");

		writeFileSync(logPath, "out\n");
		hold(logPath, job.birth, owner);
		const { path } = recordOf(cwd, { job: job.birth, owner, logPath }, outside);
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(notice.stopped, []);
		assert.ok(isLive(job.birth.pid), "the job is not stopped");
		assert.equal(existsSync(path), true, "the record outside the cache folder is not touched");
	});

	void it("stops a crashed leftover job whose records folder lies in another cache folder", async () => {
		const cwd = project();
		const otherCache = join(createTestDir(), "other-cache", "projects", "other-project", "background-jobs");
		const owner = await goneBirth();
		const job = group("sleep 30");

		const folder = createSessionFolder(jobLogTempRoot(), "01a22dc9", {
			version: 1,
			starter: owner,
			recordsDir: otherCache,
		});

		const logPath = join(folder, "j-0001.log");

		writeFileSync(logPath, "out\n");
		hold(logPath, job.birth, owner);
		const { path } = recordOf(cwd, { job: job.birth, owner, logPath }, otherCache);
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(
			notice.stopped.map((item) => item.jobId),
			["j-0001"],
		);
		assert.equal(existsSync(path), false, "the other cache's record is handled");
	});

	void it("keeps a record it cannot read, with the reason", async () => {
		const cwd = project();
		const path = join(jobRecordsDir(cwd), "s-j-0000.json");

		mkdirSync(jobRecordsDir(cwd), { recursive: true });
		writeFileSync(path, "{ not json");
		const notice = await sweepLeftoverJobs({ cwd });

		assert.equal(notice.kept.length, 1);
		assert.match(notice.kept[0].reason, /^the record could not be read: /);
		assert.match(
			formatJobSweepNotice(notice),
			/^Kept the background job record .*s-j-0000\.json: the record could not be read: /,
		);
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

		hold(logs[0], group("sleep 30").birth);
		const notice = await sweepLeftoverJobs({ cwd });

		assert.deepEqual(notice.prunedLogs, [logs[1]]);
		assert.equal(existsSync(logs[0]), true, "a held log stays");
		assert.equal(
			formatJobSweepNotice(notice),
			"Removed 1 old background job log: all job logs together are kept under 256 MiB.",
		);
		assert.equal(isEmptyJobSweepNotice(notice), false);
		assert.equal(isEmptyJobSweepNotice({ stopped: [], ended: [], kept: [], keptLogFolders: [], prunedLogs: [] }), true);
	});

	void it("leaves the job of a session whose process was started by a wrapper that exec'd it late", async () => {
		const cwd = project();
		const recordsDir = jobRecordsDir(cwd);
		const fixture = join(import.meta.dirname, "..", "..", "..", "test", "support", "background-jobs-crashed-parent.ts");

		const parent = spawn(
			"/bin/bash",
			["-c", 'sleep 6; exec "$@"', "bash", process.execPath, fixture, recordsDir, cwd],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);

		let output = "";

		parent.stdout.setEncoding("utf8");
		parent.stdout.on("data", (chunk: string) => {
			output += chunk;
		});

		try {
			await waitUntil(() => /^job \d+ /m.test(output), "the fixture's job", WAIT_MS + 6000);
			const pid = Number(/^job (\d+)/m.exec(output)?.[1]);

			groups.add(pid);
			const notice = await sweepLeftoverJobs({ cwd });

			assert.ok(emptyExceptLogs(notice), JSON.stringify(notice));
			assert.ok(isLive(pid), "the job of a live session runs on");
			assert.equal(readJobRecords(recordsDir).length, 1);
		} finally {
			parent.kill("SIGKILL");
		}
	});

	void it("protects the log of a job admitted while the sweep was reading the process table", async () => {
		const cwd = project();
		const recordsDir = jobRecordsDir(cwd);
		const artifacts = jobLogTempRoot();
		const owner = group("sleep 30");
		const twoDaysAgo = (Date.now() - 2 * DAY_MS) / 1000;

		const fillers = [1, 2, 3, 4].map((index) => {
			const dir = join(artifacts, `filler-${index}`);

			mkdirSync(dir, { recursive: true });
			const path = join(dir, "j-0001.log");

			writeFileSync(path, "");
			truncateSync(path, 65 * 1024 * 1024);
			utimesSync(path, twoDaysAgo, twoDaysAgo);
			const job = group("sleep 30").birth;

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

		const notice = await sweepLeftoverJobs({
			cwd,
			readProcessTable: async (args) => {
				const dir = createTestDir();

				mkdirSync(join(artifacts, "this-session"), { recursive: true });

				const job = startBashJob({
					command: "sleep 30",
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

				return readProcessTableWithPs(args);
			},
		});

		assert.ok(admitted, "the job was admitted during the listing");
		assert.equal(existsSync(admitted.logPath), true, "the admitted job's log stays");
		assert.deepEqual(notice.prunedLogs, [], "nothing else was prunable");
		assert.ok(fillers.every((path) => existsSync(path)));
	});

	void it("a clock stepped after the start makes both births unprovable: the job is reported, never signaled", async (t) => {
		const cwd = project();
		const owner = group("sleep 30");
		const job = group("sleep 30");

		const { path } = recordOf(cwd, {
			job: { pid: job.birth.pid, startedAt: await readProcessStart(job.birth.pid) },
			owner: { pid: owner.birth.pid, startedAt: await readProcessStart(owner.birth.pid) },
		});

		t.mock.timers.enable({ apis: ["Date"], now: Date.now() + 60_000 });
		const notice = await sweepLeftoverJobs({ cwd });
		t.mock.timers.reset();

		assert.deepEqual(notice.stopped, []);
		assert.equal(notice.kept.length, 1);
		assert.match(
			notice.kept[0].reason,
			/is listed with another start time, so the sweep cannot tell whether that session is gone/,
		);

		assert.ok(isLive(job.birth.pid), "nothing was signaled");
		assert.equal(existsSync(path), true);
	});

	void it("the scheduler runs the sweep after the session start and reports through notify, not for a child session", async () => {
		const cwd = project();
		const { record } = recordOf(cwd, { job: await goneBirth(), owner: await goneBirth() });
		const notices: Array<{ message: string; level: string }> = [];

		scheduleLeftoverJobSweep(extensionContext({ cwd }), (message, level) => notices.push({ message, level }));
		assert.equal(notices.length, 0, "nothing runs on the startup path");
		await waitUntil(() => notices.length === 1, "the sweep's notice", WAIT_MS);
		assert.equal(notices[0].level, "info");
		assert.match(notices[0].message, new RegExp(`^Background job ${record.jobId} of session s-1 has ended`));
		recordOf(cwd, { jobId: "j-0002", job: await goneBirth(), owner: await goneBirth() });
		process.env.PI_SUBAGENT_SESSION = "child";
		scheduleLeftoverJobSweep(extensionContext({ cwd }), (message, level) => notices.push({ message, level }));
		delete process.env.PI_SUBAGENT_SESSION;
		const parentNotices: string[] = [];
		scheduleLeftoverJobSweep(extensionContext({ cwd }), (message) => parentNotices.push(message));
		await waitUntil(() => parentNotices.length === 1, "the parent session's later sweep", WAIT_MS);
		assert.match(parentNotices[0] ?? "", /^Background job j-0002 of session s-1 has ended/);
		assert.equal(notices.length, 1, "a child session never sweeps");
	});
});
