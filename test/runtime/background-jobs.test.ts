import { execFile, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { LOG_CUT_MARKER_PREFIX } from "../../src/runtime/background-job-log.ts";
import {
	type BackgroundJob,
	findJob,
	type JobRecordStore,
	listJobs,
	type ProcessTools,
	type ProcessToolsLoader,
	refreshLeftovers,
	runningJobCount,
	startJob,
	STOP_ESCALATION_MS,
	stopAllJobs,
	stopJob,
	stopLeftovers,
	subscribeJobs,
} from "../../src/runtime/background-jobs.ts";
import {
	createProcessGroupInspector,
	PS_IDENTITY_ARGS,
	type ProcessTableReader,
	readProcessRows,
	readProcessTableWithPs,
} from "../../src/runtime/process-group-liveness.ts";
import { mock } from "node:test";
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

interface StartedOptions {
	timeoutMs?: number;
	cwd?: string;
	dir?: string;
	processTools?: ProcessToolsLoader;
	logSizeLimitBytes?: number;
	records?: JobRecordStore;
}

function started(command: string, options: StartedOptions = {}) {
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
		processTools: options.processTools,
		logSizeLimitBytes: options.logSizeLimitBytes,
		records: options.records,
	});

	return { dir, job, ended };
}

/** The production process tools over a process table reader of the test's choice; a failed listing reads as no rows, as in production. */
function toolsReading(readProcessTable: ProcessTableReader): ProcessTools {
	return {
		inspector: createProcessGroupInspector({ readProcessTable }),
		readRows: () =>
			readProcessTable(PS_IDENTITY_ARGS).then(
				(table) => readProcessRows(table),
				() => undefined,
			),
	};
}

/**
 * Process tools whose scan never answers (a `ps` past its own timeout): the stop can neither confirm nor refute
 * live members by its deadline, so its verdict is "not seen stopped", while its timers must still act on time.
 */
const stalledTools: ProcessToolsLoader = async () => ({
	inspector: { groupExists: () => true, knownStopped: () => false, mayHaveLiveMembers: () => new Promise(() => {}) },
	readRows: () => new Promise(() => {}),
});

/** Process tools whose listing fails: the exit scan can neither name nor deny leftovers. */
const failingTools: ProcessToolsLoader = async () => toolsReading(() => Promise.reject(new Error("ps failed")));

/** The real process table, answered this much later: the exit scan of a job takes at least that long. */
function slowTools(delayMs: number): ProcessToolsLoader {
	return async () =>
		toolsReading(async (args) => {
			await new Promise((resolve) => setTimeout(resolve, delayMs));

			return readProcessTableWithPs(args);
		});
}

/**
 * Process tools whose every listing waits for the test: `release()` answers the oldest pending read with the real
 * table, `fail()` with an error. The exit scan, a leftover stop and a status each read once, in that order. With
 * `scriptedStop`, a stop's group inspection answers "gone" when the test opens the stop gate instead of reading ps,
 * so a cleanup verdict can be placed exactly, whatever a late-reaping runner leaves behind.
 */
function heldTools(options: { scriptedStop?: boolean } = {}) {
	const pending: Array<{ resolve: (table: string) => void; reject: (error: Error) => void; args: readonly string[] }> =
		[];

	let openStopGate!: () => void;

	const stopGate = new Promise<false>((resolve) => {
		openStopGate = () => resolve(false);
	});

	const loader: ProcessToolsLoader = async () => {
		const tools = toolsReading(
			(args) =>
				new Promise<string>((resolve, reject) => {
					pending.push({ resolve, reject, args });
				}),
		);

		if (!options.scriptedStop) return tools;

		return {
			...tools,
			inspector: { groupExists: () => true, knownStopped: () => false, mayHaveLiveMembers: () => stopGate },
		};
	};

	return {
		loader,
		pending,
		openStopGate: () => openStopGate(),
		release: async () => {
			const read = pending.shift();

			assert.ok(read, "a listing is pending");
			read.resolve(await readProcessTableWithPs(read.args));
		},
		fail: () => {
			const read = pending.shift();

			assert.ok(read, "a listing is pending");
			read.reject(new Error("ps failed"));
		},
	};
}

/** A record store over a folder: the record of a job is a file named after its id. */
function recordStore(dir: string) {
	const written: string[] = [];

	const store: JobRecordStore = {
		write: (job) => {
			const path = join(dir, `${job.id}.json`);

			writeFileSync(path, JSON.stringify({ id: job.id, pid: job.pid }));
			written.push(path);

			return path;
		},
		remove: (path) => {
			spawnSync("rm", ["-f", path]);
		},
	};

	return { store, written };
}

/** A command that leaves a `sleep` in the job's group and exits by itself, with the sleeper's pid in child.pid. */
const LEAVES_SLEEPER = `${LONG_COMMAND} & echo $! > child.pid; exit 0`;

/**
 * A command that leaves a process in the job's group and exits by itself, with that process's pid in child.pid: the
 * process lives until the test calls `releaseLeftover`, so it is alive at the exit scan however loaded the machine is.
 */
const LEAVES_HELD = "(until [ -e release ]; do sleep 0.01; done) & echo $! > child.pid; exit 0";

/** Lets the leftover of `LEAVES_HELD` end by itself. */
function releaseLeftover(dir: string): void {
	writeFileSync(join(dir, "release"), "");
}

/**
 * The time limit of the job that `start` starts, fired by the test instead of the clock: `fireIfArmed` runs it now
 * unless the job has cleared it, as the clock reaching the limit would. Only the timer of `limitMs` is taken; the
 * job's other timers run as usual.
 */
function testFiredTimeLimit<T>(limitMs: number, start: () => T) {
	const realSetTimeout = globalThis.setTimeout;
	const realClearTimeout = globalThis.clearTimeout;
	const armed = new Set<unknown>();
	let fire: (() => void) | undefined;

	const clears = mock.method(globalThis, "clearTimeout", (handle?: Parameters<typeof clearTimeout>[0]) => {
		armed.delete(handle);
		realClearTimeout(handle);
	});

	const sets = mock.method(globalThis, "setTimeout", (callback: () => void, ms?: number) => {
		// Far past any test: the real timer never fires; `fireIfArmed` stands for it.
		const handle = realSetTimeout(callback, ms === limitMs ? 2 ** 31 - 1 : ms);

		if (ms === limitMs) {
			fire = callback;
			armed.add(handle);
		}

		return handle;
	});

	let result: T;

	try {
		result = start();
	} finally {
		sets.mock.restore();
	}

	return {
		started: result,
		fireIfArmed: () => {
			if (fire !== undefined && armed.size > 0) fire();
		},
		restore: () => clears.mock.restore(),
	};
}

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
		const { dir, job } = started(TERM_IMMUNE_GRANDCHILD, { processTools: stalledTools });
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

	void it("cuts the log of a chatty job at the limit, keeps the job running, and counts the cuts", async () => {
		const { job, ended } = started("while true; do echo line of output; done", { logSizeLimitBytes: 64 * 1024 });

		await waitUntil(() => (findJob(job.id)?.logCuts ?? 0) >= 2, "two cuts", WAIT_MS);
		assert.equal(job.state, "running", "the job runs on after a cut");
		assert.ok(readFileSync(job.logPath, "utf8").includes(LOG_CUT_MARKER_PREFIX), "the log holds the cut marker");
		stopJob(job.id);
		assert.equal((await ended).state, "stopped");
	});

	void it("never cuts the log of a job that stays under the limit", async () => {
		const { job, ended } = started("echo hello", { logSizeLimitBytes: 64 * 1024 });

		assert.equal((await ended).logCuts, 0);
		assert.equal(readFileSync(job.logPath, "utf8"), "hello\n");
	});

	void it("keeps capping the log of a writer the command left behind, until that writer is stopped", async () => {
		const { job, ended } = started("(while true; do echo left behind; done) & exit 0", {
			logSizeLimitBytes: 64 * 1024,
		});

		const end = await ended;

		assert.equal(end.state, "exited");
		assert.equal(end.exitCode, 0);
		assert.equal(end.leftovers?.kind, "processes", "the writer is a leftover");
		const cutsAtEnd = end.logCuts;

		await waitUntil(() => (findJob(job.id)?.logCuts ?? 0) > cutsAtEnd + 1, "cuts after the shell's exit", WAIT_MS);
		assert.equal(await stopLeftovers(job.id), "signaled");
		await waitUntil(() => findJob(job.id)?.leftovers === undefined, "the leftover writer to be gone", WAIT_MS);
		const cutsAfterStop = findJob(job.id)?.logCuts ?? 0;

		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.equal(findJob(job.id)?.logCuts, cutsAfterStop, "no cut once the writer is gone");
	});

	void it("a command that leaves a process in its group ends as exited with the leftover named, and stopLeftovers ends it", async () => {
		const { dir, job, ended } = started(LEAVES_SLEEPER);
		const end = await ended;
		const sleeper = await grandchildPid(dir);

		assert.equal(end.state, "exited");
		assert.equal(end.exitCode, 0);
		assert.deepEqual(
			end.leftovers?.kind === "processes" ? end.leftovers.members.map((member) => member.pid) : undefined,
			[sleeper],
		);
		assert.ok(isLive(sleeper), "the leftover runs after the job's end");
		assert.equal(runningJobCount(), 0, "a job with leftovers has ended");
		assert.equal(stopJob(job.id)?.state, "exited", "a plain stop of an exited job changes nothing");
		assert.ok(isLive(sleeper));
		assert.equal(await stopLeftovers(job.id), "signaled");
		await waitUntil(() => !isLive(sleeper), "the leftover to end", WAIT_MS);
		await waitUntil(() => findJob(job.id)?.leftovers === undefined, "the leftovers to be forgotten", WAIT_MS);
		assert.equal(await stopLeftovers(job.id), "none");
	});

	void it("a leftover that ended by itself is found gone at the next stop, without a signal to its reused group id", async () => {
		const { dir, job, ended } = started(LEAVES_HELD);
		const end = await ended;
		const leftover = await grandchildPid(dir);

		assert.equal(end.leftovers?.kind, "processes");
		releaseLeftover(dir);
		await waitUntil(() => !isLive(leftover), "the released leftover to end", WAIT_MS);
		assert.equal(await stopLeftovers(job.id), "gone");
		assert.equal(findJob(job.id)?.leftovers, undefined);
		assert.equal(await refreshLeftovers(job.id), undefined);
	});

	void it("a plain command reports no leftovers, and so does one whose group holds only a zombie", async () => {
		const plain = await started("true").ended;

		assert.equal(plain.leftovers, undefined);
		// perl forks a child that exits at once, leaves the job's group itself, then waits long enough for the child to
		// be a zombie (ps says so) before it lets the shell exit: the job's group then holds only that zombie, which never
		// runs again.

		const zombieOnly = started(
			"perl -e 'my $c = fork; if ($c == 0) { select(undef, undef, undef, 0.05); exit 0 } setpgrp(0, 0); " +
				"select(undef, undef, undef, 0.01) until `ps -o stat= -p $c` =~ /Z/; " +
				'open(my $f, ">", "ready"); close $f; sleep 30\' & echo $! > perl.pid; ' +
				"until [ -e ready ]; do sleep 0.01; done; exit 0",
		);

		try {
			const end = await zombieOnly.ended;

			assert.equal(end.state, "exited");
			assert.equal(end.exitCode, 0);
			assert.equal(end.leftovers, undefined, "a zombie is not a running process");
		} finally {
			process.kill(Number(readFileSync(join(zombieOnly.dir, "perl.pid"), "utf8").trim()), "SIGKILL");
		}
	});

	void it("says when the group after the exit could not be read, and never signals what it could not confirm", async () => {
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: failingTools });
		const sleeper = await grandchildPid(dir);

		try {
			assert.deepEqual((await ended).leftovers, { kind: "unconfirmed" });
			assert.equal(await stopLeftovers(job.id), "unconfirmed");
			assert.ok(isLive(sleeper), "nothing was signaled");
		} finally {
			process.kill(sleeper, "SIGKILL");
		}
	});

	void it("the time limit does not fire during the exit scan: the command's own exit is its end", async () => {
		const held = heldTools();
		const limitMs = 300;

		const limit = testFiredTimeLimit(limitMs, () =>
			started(LEAVES_SLEEPER, { timeoutMs: limitMs, processTools: held.loader }),
		);

		const { dir, job, ended } = limit.started;
		const sleeper = await grandchildPid(dir);

		try {
			await waitUntil(() => held.pending.length === 1, "the exit scan's listing", WAIT_MS);
			// The clock reaches the time limit while the exit scan runs.
			limit.fireIfArmed();
			await held.release();
			const end = await ended;

			assert.equal(end.state, "exited");
			assert.equal(end.exitCode, 0);
			assert.equal(end.leftovers?.kind, "processes");
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.equal(held.pending.length, 0, "no stop of what the command left behind was started");
			assert.ok(isLive(sleeper), "the time limit of the command did not reach what it left behind");
		} finally {
			limit.restore();
			process.kill(sleeper, "SIGKILL");
		}

		assert.equal(findJob(job.id)?.state, "exited");
	});

	void it("a stop during the exit scan reaches what the command left behind and keeps the command's own exit", async () => {
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: slowTools(600) });
		const sleeper = await grandchildPid(dir);

		await waitUntil(() => findJob(job.id)?.exitCode === 0, "the shell's exit to be recorded", WAIT_MS);
		assert.equal(findJob(job.id)?.state, "running", "the exit scan is in progress");
		stopJob(job.id);
		await waitUntil(() => !isLive(sleeper), "the stop to reach the leftover", WAIT_MS);
		const end = await ended;

		assert.equal(end.state, "exited", "the command exited by itself; the stop ended only what it left behind");
		assert.equal(end.exitCode, 0);
	});

	void it("the session's end during an exit scan does not wait for it, leaves what the command left behind, and the late report goes nowhere", async () => {
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: slowTools(600) });
		const sleeper = await grandchildPid(dir);

		await waitUntil(() => findJob(job.id)?.exitCode === 0, "the shell's exit to be recorded", WAIT_MS);
		const startedAt = Date.now();

		try {
			assert.deepEqual(await stopAllJobs(), []);
			assert.ok(Date.now() - startedAt < 500, "the session's end did not await the scan");
			assert.ok(isLive(sleeper), "a leftover is the command's own at the session's end too");
			const end = await ended;

			assert.equal(end.state, "exited");
			assert.equal(end.stoppedBySessionEnd, true, "a report after the session's end reaches nobody");
			assert.deepEqual(listJobs(), []);
		} finally {
			process.kill(sleeper, "SIGKILL");
		}
	});

	void it("writes the crash record once the process is known and removes it with the processes", async () => {
		const dir = createTestDir();
		const { store, written } = recordStore(dir);
		const exited = started("true", { records: store });

		assert.equal(written.length, 1);
		assert.equal(existsSync(written[0]), true);
		assert.equal(JSON.parse(readFileSync(written[0], "utf8")).pid, exited.job.pid);
		await exited.ended;
		assert.equal(existsSync(written[0]), false, "gone with the command's own exit");
		const stopped = started(LONG_COMMAND, { records: store });

		stopJob(stopped.job.id);
		await stopped.ended;
		await waitUntil(() => !existsSync(written[1]), "the record to go once the group is seen gone", WAIT_MS);
		const leftovers = started(LEAVES_SLEEPER, { dir, records: store });
		const sleeper = await grandchildPid(dir);

		try {
			await leftovers.ended;
			assert.equal(existsSync(written[2]), true, "the record lives while a process of the job lives");
			assert.equal(await stopLeftovers(leftovers.job.id), "signaled");
			await waitUntil(() => !existsSync(written[2]), "the record to go with the leftover", WAIT_MS);
		} finally {
			if (isLive(sleeper)) process.kill(sleeper, "SIGKILL");
		}

		const brief = started(LEAVES_HELD, { dir, records: store });

		await brief.ended;
		assert.equal(existsSync(written[3]), true);
		releaseLeftover(dir);
		await waitUntil(
			() => !isLive(Number(readFileSync(join(dir, "child.pid"), "utf8").trim())),
			"the released leftover to end",
			WAIT_MS,
		);
		assert.equal(await refreshLeftovers(brief.job.id), undefined);
		assert.equal(existsSync(written[3]), false, "a look that finds the leftovers gone removes the record");
	});

	void it("keeps the crash record of a stop that was not seen complete, so the next session start can find the group", async () => {
		const dir = createTestDir();
		const { store, written } = recordStore(dir);
		const { job } = started(TERM_IMMUNE_GRANDCHILD, { dir, records: store, processTools: stalledTools });
		const grandchild = await grandchildPid(dir);

		stopJob(job.id);
		await waitUntil(() => !isLive(grandchild), "the escalation to end the grandchild", WAIT_MS);
		assert.deepEqual(
			(await stopAllJobs()).map((entry) => entry.id),
			[job.id],
		);
		assert.equal(existsSync(written[0]), true, "an unproven stop keeps its record");
	});

	void it("a crash record that cannot be removed is noted on the job, which still ends for everyone", async () => {
		const dir = createTestDir();
		const { store, written } = recordStore(dir);

		const stuck: JobRecordStore = {
			write: store.write,
			remove: (path) => {
				throw new Error(`EACCES: ${path} is pinned`);
			},
		};

		const end = await started("true", { records: stuck }).ended;

		assert.equal(end.state, "exited");
		assert.equal(runningJobCount(), 0);
		assert.match(end.recordError ?? "", new RegExp(`^the crash record ${written[0]} could not be removed: EACCES: `));
		assert.equal(existsSync(written[0]), true, "the sweep at a later session start removes it");
	});

	void it("a crash record that cannot be written is noted on the job, which runs on", async () => {
		const broken: JobRecordStore = {
			write: () => {
				throw new Error("EACCES: no records here");
			},
			remove: () => {},
		};

		const { job, ended } = started(LONG_COMMAND, { records: broken });

		assert.equal(job.state, "running");
		assert.match(job.recordError ?? "", /crash record could not be written: EACCES: no records here/);
		stopJob(job.id);
		assert.equal((await ended).state, "stopped");
	});
	void it("a status that reads the group while a stop's cleanup clears the leftovers finds them gone, and nothing throws", async () => {
		const held = heldTools({ scriptedStop: true });

		const { dir, job, ended } = started(TERM_IMMUNE_GRANDCHILD.replace("; wait", "; exit 0"), {
			processTools: held.loader,
		});

		const grandchild = await grandchildPid(dir);

		try {
			await waitUntil(() => held.pending.length === 1, "the exit scan's listing", WAIT_MS);
			await held.release();
			assert.equal((await ended).leftovers?.kind, "processes");
			const stopping = stopLeftovers(job.id);

			await waitUntil(() => held.pending.length === 1, "the stop's listing", WAIT_MS);
			await held.release();
			assert.equal(await stopping, "signaled");
			// The status's listing waits; meanwhile the stop's cleanup gets its verdict (gone) and clears the leftovers.
			const refreshing = refreshLeftovers(job.id);

			await waitUntil(() => held.pending.length === 1, "the status's listing", WAIT_MS);
			held.openStopGate();
			await waitUntil(() => findJob(job.id)?.leftovers === undefined, "the cleanup to clear the leftovers", WAIT_MS);
			await held.release();
			assert.equal(await refreshing, undefined);
		} finally {
			// The scripted verdict signaled nothing beyond the SIGTERM the leftover ignores.
			if (isLive(grandchild)) process.kill(grandchild, "SIGKILL");
		}
	});

	void it("a leftover that starts a successor in the group and exits leaves the group unconfirmed: kept, never signaled", async () => {
		// A, the recorded leftover, starts B once the test says go, after the exit scan, and exits; B runs on in the job's group.
		const { dir, job, ended } = started(
			"bash -c 'until [ -e go ]; do sleep 0.01; done; sleep 30 & echo $! > successor.pid' & echo $! > child.pid; exit 0",
		);

		const end = await ended;
		const a = await grandchildPid(dir);
		const recorded = end.leftovers?.kind === "processes" ? end.leftovers.members.map((member) => member.pid) : [];

		assert.ok(recorded.includes(a), `A among the recorded leftovers: ${recorded.join(", ")}`);
		writeFileSync(join(dir, "go"), "");
		await waitUntil(() => existsSync(join(dir, "successor.pid")), "the successor", WAIT_MS);
		const b = Number(readFileSync(join(dir, "successor.pid"), "utf8").trim());

		assert.ok(!recorded.includes(b), "B was started after the scan");

		try {
			await waitUntil(() => recorded.every((pid) => !isLive(pid)), "the recorded leftovers to end", WAIT_MS);
			assert.ok(isLive(b));
			assert.deepEqual(await refreshLeftovers(job.id), { kind: "unconfirmed" });
			assert.equal(await stopLeftovers(job.id), "unconfirmed");
			assert.ok(isLive(b), "an unproven group is never signaled");
			assert.equal(
				findJob(job.id)?.leftovers?.kind,
				"unconfirmed",
				"the job still knows the group may hold its leftovers",
			);
		} finally {
			process.kill(b, "SIGKILL");
		}

		await waitUntil(() => !isLive(b), "the successor to end", WAIT_MS);
		assert.equal(await refreshLeftovers(job.id), undefined, "nothing runs there any more");
	});

	void it("a stop during the exit scan signals nothing until the scan has proven what the command left behind", async () => {
		const held = heldTools();
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: held.loader });
		const sleeper = await grandchildPid(dir);

		await waitUntil(() => held.pending.length === 1, "the exit scan's listing", WAIT_MS);
		assert.equal(findJob(job.id)?.exitCode, 0, "the shell has exited");
		stopJob(job.id);
		await new Promise((resolve) => setTimeout(resolve, 300));
		assert.ok(isLive(sleeper), "no signal on the group number alone");
		await held.release();
		const end = await ended;

		assert.equal(end.state, "exited");
		assert.equal(end.leftovers?.kind, "processes");
		await waitUntil(() => held.pending.length === 1, "the deferred stop's listing", WAIT_MS);
		await held.release();
		await waitUntil(() => !isLive(sleeper), "the proven leftover to be stopped", WAIT_MS);
	});

	void it("a stop during an exit scan that cannot read the group signals nothing at all", async () => {
		const held = heldTools();
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: held.loader });
		const sleeper = await grandchildPid(dir);

		try {
			await waitUntil(() => held.pending.length === 1, "the exit scan's listing", WAIT_MS);
			stopJob(job.id);
			held.fail();
			const end = await ended;

			assert.equal(end.state, "exited");
			assert.deepEqual(end.leftovers, { kind: "unconfirmed" });
			await new Promise((resolve) => setTimeout(resolve, 300));
			assert.ok(isLive(sleeper), "an unconfirmed group is never signaled");
			assert.equal(held.pending.length, 0, "no stop was attempted");
		} finally {
			process.kill(sleeper, "SIGKILL");
		}
	});

	void it("a report that throws is said on stderr, and the job still ends for its subscribers", async () => {
		const dir = createTestDir();
		const errors = mock.method(console, "error", () => {});
		const changes: number[] = [];
		const unsubscribe = subscribeJobs(() => changes.push(runningJobCount()));

		try {
			const job = startJob({
				command: "true",
				cwd: dir,
				logPathFor: (id) => join(dir, `${id}.log`),
				onEnd: () => {
					throw new Error("the sink is gone");
				},
			});

			await waitUntil(() => findJob(job.id)?.state === "exited", "the job to end", WAIT_MS);
			assert.deepEqual(changes, [1, 0], "the subscribers heard the end");
			assert.equal(errors.mock.callCount(), 1);
			assert.match(
				String(errors.mock.calls[0].arguments[0]),
				new RegExp(`^\\[pi-subagents\\] the end of background job ${job.id} could not be reported: the sink is gone$`),
			);
		} finally {
			unsubscribe();
			errors.mock.restore();
		}
	});
});
