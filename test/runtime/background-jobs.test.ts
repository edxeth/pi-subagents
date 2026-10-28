import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import {
	type BackgroundJob,
	findJob,
	type StopInspector,
	listJobs,
	readLogTail,
	runningJobCount,
	startJob,
	STOP_ESCALATION_MS,
	stopAllJobs,
	stopJob,
	subscribeJobs,
} from "../../src/runtime/background-jobs.ts";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../support/index.ts";

/** Long enough for the SIGKILL escalation (2 s) to land on a loaded machine. */
const WAIT_MS = 5000;

/** Real processes: a `sleep` outlives the test unless the job is stopped. */
const LONG_COMMAND = "sleep 30";

/** A grandchild that ignores SIGTERM: only the SIGKILL escalation ends it. */
const TERM_IMMUNE_GRANDCHILD = "(trap '' TERM; exec sleep 30) & echo $! > child.pid; wait";

/**
 * Whether the process may still run: it exists and is not a zombie. A grandchild the stop killed becomes a zombie
 * until its new parent reaps it, which a late-reaping runner does only at its end; `kill(pid, 0)` cannot tell.
 */
function isLive(pid: number): boolean {
	// `ps` exits 1 for a pid that is gone, with no output.
	const stat = spawnSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim();

	return stat !== "" && !stat.startsWith("Z");
}

function started(
	command: string,
	options: { timeoutMs?: number; cwd?: string; dir?: string; inspector?: StopInspector } = {},
) {
	const dir = options.dir ?? createTestDir();
	let end!: (job: BackgroundJob) => void;

	const ended = new Promise<BackgroundJob>((resolve) => {
		end = resolve;
	});

	const job = startJob({
		command,
		cwd: options.cwd ?? dir,
		timeoutMs: options.timeoutMs,
		logPathFor: (id) => join(dir, "logs", `${id}.log`),
		onEnd: end,
		inspector: options.inspector,
	});

	return { dir, job, ended };
}

/**
 * An inspector whose scan never answers (a `ps` past its own timeout): the stop can neither confirm nor refute
 * live members by its deadline, so its verdict is "not seen stopped", while its timers must still act on time.
 */
const stalledInspector: StopInspector = async () => ({
	groupExists: () => true,
	knownStopped: () => false,
	mayHaveLiveMembers: () => new Promise(() => {}),
});

async function grandchildPid(dir: string): Promise<number> {
	await waitUntil(() => existsSync(join(dir, "child.pid")), "the grandchild's pid file", WAIT_MS);

	return Number(readFileSync(join(dir, "child.pid"), "utf8").trim());
}

void describe("background jobs", () => {
	afterEach(async () => {
		await stopAllJobs();
	});

	void it("runs the command with both output streams in its log and reports the exit status", async () => {
		const { job, ended } = started("echo out; echo err 1>&2; exit 3");

		assert.match(job.id, /^j-[0-9a-f]{4}$/);
		assert.equal(job.state, "running");
		assert.ok(job.pid, "the job has a process id");
		assert.equal(runningJobCount(), 1);
		const end = await ended;

		assert.equal(end.id, job.id);
		assert.equal(end.state, "exited");
		assert.equal(end.exitCode, 3);
		assert.ok(end.endedAt !== undefined && end.endedAt >= end.startedAt);
		assert.equal(readFileSync(job.logPath, "utf8"), "out\nerr\n");
		assert.equal(runningJobCount(), 0);
		assert.equal(findJob(job.id)?.state, "exited");
	});

	void it("stop ends the job's whole process group and reports it as stopped", async () => {
		// A grandchild in the job's process group: the stop must reach it too, not only the shell.
		const { dir, job, ended } = started(`${LONG_COMMAND} & echo $! > child.pid; wait`);
		const grandchild = await grandchildPid(dir);

		assert.ok(isLive(grandchild), "the grandchild runs");
		assert.equal(stopJob(job.id)?.id, job.id);
		const end = await ended;

		assert.equal(end.state, "stopped");
		await waitUntil(() => !isLive(grandchild), "the grandchild to end", WAIT_MS);
		assert.equal(stopJob(job.id)?.state, "stopped", "a second stop of an ended job changes nothing");
		assert.equal(stopJob("j-0000"), undefined);
	});

	void it("the SIGKILL escalation reaches a grandchild that ignores SIGTERM after the shell has exited", async () => {
		const { dir, job, ended } = started(TERM_IMMUNE_GRANDCHILD);
		const grandchild = await grandchildPid(dir);

		stopJob(job.id);
		const end = await ended;

		assert.equal(end.state, "stopped");
		assert.ok(isLive(grandchild), "SIGTERM did not end the grandchild");
		await waitUntil(() => !isLive(grandchild), "the escalation to end the grandchild", WAIT_MS);
	});

	void it("a shell ended by a signal from outside reports the signal and no exit code", async () => {
		const { job, ended } = started(LONG_COMMAND);

		assert.ok(job.pid !== undefined);
		process.kill(job.pid, "SIGKILL");
		const end = await ended;

		assert.equal(end.state, "exited");
		assert.equal(end.exitCode, null);
		assert.equal(end.signal, "SIGKILL");
	});

	void it("a scan that cannot answer by the deadline delays neither the SIGKILL nor the return, and the job is reported as not seen stopped", async () => {
		const { dir, job } = started(TERM_IMMUNE_GRANDCHILD, { inspector: stalledInspector });
		const grandchild = await grandchildPid(dir);
		const stoppedAt = Date.now();

		stopJob(job.id);
		// The SIGKILL runs on a timer at the escalation (2 s), whatever the scan does.
		await waitUntil(() => !isLive(grandchild), "the escalation to end the grandchild", STOP_ESCALATION_MS + 500);
		const unproven = await stopAllJobs();

		assert.deepEqual(
			unproven.map((entry) => entry.id),
			[job.id],
			"without a scan's answer the stop cannot confirm the group stopped",
		);
		assert.ok(
			Date.now() - stoppedAt < STOP_ESCALATION_MS + 1000,
			`the stop returned at its deadline: ${Date.now() - stoppedAt} ms`,
		);
	});

	void it("a time limit stops the job and reports it as timed out", async () => {
		const { job, ended } = started(LONG_COMMAND, { timeoutMs: 200 });
		const end = await ended;

		assert.equal(end.state, "timed-out");
		assert.ok(job.pid !== undefined && !isLive(job.pid));
	});

	void it("a command that cannot start fails with the reason, and the failure is reported", async () => {
		const { job, ended } = started("true", { cwd: "/nonexistent/background-jobs" });
		const end = await ended;

		assert.equal(end.id, job.id);
		assert.equal(end.state, "failed");
		assert.match(end.error ?? "", /ENOENT/);
		assert.equal(runningJobCount(), 0);
	});

	void it("reports the end before it notifies subscribers, so a hold that ends at a running count of zero finds the report queued", async () => {
		const seen: Array<{ at: "end" | "change"; running: number }> = [];
		const unsubscribe = subscribeJobs(() => seen.push({ at: "change", running: runningJobCount() }));
		const dir = createTestDir();

		const job = startJob({
			command: "true",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: () => seen.push({ at: "end", running: runningJobCount() }),
		});

		await waitUntil(() => findJob(job.id)?.state === "exited", "the job to end", WAIT_MS);
		unsubscribe();
		assert.deepEqual(seen, [
			{ at: "change", running: 1 },
			{ at: "end", running: 0 },
			{ at: "change", running: 0 },
		]);
	});

	void it("notifies subscribers when a job starts and ends, and lists jobs in start order", async () => {
		const changes: number[] = [];
		const unsubscribe = subscribeJobs(() => changes.push(runningJobCount()));
		const first = started("true");
		const second = started(LONG_COMMAND);

		await first.ended;
		assert.deepEqual(
			listJobs().map((job) => job.id),
			[first.job.id, second.job.id],
		);
		assert.deepEqual(changes, [1, 2, 1]);
		unsubscribe();
		stopJob(second.job.id);
		await second.ended;
		assert.deepEqual(changes, [1, 2, 1], "an unsubscribed listener hears nothing");
	});

	void it("never reuses a log file: an id whose log exists is replaced", () => {
		const dir = createTestDir();
		const offered: string[] = [];

		const job = startJob({
			command: "true",
			cwd: dir,
			logPathFor: (id) => {
				offered.push(id);

				// The first offered id already has a log, as after a resume of the session in a new process.
				if (offered.length === 1) writeFileSync(join(dir, `${id}.log`), "old output\n");

				return join(dir, `${id}.log`);
			},
			onEnd: () => {},
		});

		assert.equal(offered.length, 2);
		assert.notEqual(job.id, offered[0]);
		assert.equal(job.id, offered[1]);
	});

	void it("stopAllJobs stops every running job, returns once their process groups are gone, and forgets every job", async () => {
		const done = started("true");
		const immune = started(TERM_IMMUNE_GRANDCHILD);
		const grandchild = await grandchildPid(immune.dir);

		await done.ended;
		const unproven = await stopAllJobs();

		assert.deepEqual(unproven, []);
		assert.equal((await immune.ended).state, "stopped");
		// Gone when the stop returned, not later: nothing may outlive the session's end.
		assert.equal(isLive(grandchild), false, "the TERM-immune grandchild ended before the stop returned");
		assert.deepEqual(listJobs(), [], "a new session in this process starts without the old jobs");
		assert.equal(runningJobCount(), 0);
	});

	void it("stopAllJobs also waits for the group of a job stopped earlier whose shell has already exited", async () => {
		const { dir, job, ended } = started(TERM_IMMUNE_GRANDCHILD);
		const grandchild = await grandchildPid(dir);

		stopJob(job.id);
		assert.equal((await ended).state, "stopped", "the shell exited on SIGTERM");
		assert.ok(isLive(grandchild), "the grandchild ignored it");
		await stopAllJobs();
		assert.equal(isLive(grandchild), false, "the pending escalation was awaited");
	});

	void it("a parent that exits right after the awaited stop leaves no process behind (Pi exits after its shutdown handlers)", async () => {
		const dir = createTestDir();

		const { stdout } = await promisify(execFile)(
			process.execPath,
			[join(import.meta.dirname, "..", "support", "background-jobs-exiting-parent.ts"), dir],
			{ encoding: "utf8", timeout: WAIT_MS * 4 },
		);

		const grandchild = Number(/grandchild (\d+)/.exec(stdout)?.[1]);

		assert.ok(grandchild > 0, stdout);
		assert.match(stdout, /stopped 0/);
		assert.equal(isLive(grandchild), false, "the TERM-immune grandchild is gone when the parent has exited");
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
