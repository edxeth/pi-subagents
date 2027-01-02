import { execFile, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { LOG_CUT_MARKER_PREFIX, LOG_SIZE_POLL_MS } from "../log/background-job-log.ts";
import {
	groupExists,
	JOB_STOP_ESCALATION_MS,
	type ProcessToolsLoader,
	STOP_VERDICT_MS,
} from "../background-job-group.ts";
import {
	type BackgroundJob,
	findJob,
	listJobs,
	refreshLeftovers,
	runningJobCount,
	stopAllJobs,
	stopJob,
	stopLeftovers,
	subscribeJobOutput,
	subscribeJobs,
	type TimeLimitArmer,
} from "../background-jobs.ts";
import type { JobRecordStore, StartJobOptions } from "../started-jobs.ts";
import { startBashJob } from "../../../test/support/bash-jobs.ts";
import {
	patientTools,
	stalledTools,
	failingTools,
	unavailableTools,
	gatedTools,
	heldTools,
} from "./job-process-probes.ts";
import { mock } from "node:test";
import { afterEach, assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { eventually, isLive, jobsReach, LONG_COMMAND, psWithoutTimeLimit } from "../../../test/support/job-waits.ts";
import { endStartedJobs, killGroupNamedIn } from "../../../test/support/started-processes.ts";
import { onStopClock, STOP_POLL_MS } from "../../../test/support/stop-clock.ts";

const TERM_IMMUNE_LEFTOVER = `(trap '' TERM; exec sh -c 'echo $$ > child.pid; exec ${LONG_COMMAND}') & true`;

const TERM_IMMUNE_GRANDCHILD = `${TERM_IMMUNE_LEFTOVER}; wait`;

interface StartedOptions {
	timeLimitMs?: number;
	cwd?: string;
	dir?: string;
	shell?: string;
	processTools?: ProcessToolsLoader;
	logSizeLimitBytes?: number;
	records?: JobRecordStore;
	armTimeLimit?: TimeLimitArmer;
	onOperatorCleanup?: StartJobOptions["onOperatorCleanup"];
}

function started(command: string, options: StartedOptions = {}) {
	const dir = options.dir ?? createTestDir();
	let end!: (job: BackgroundJob) => void;

	mkdirSync(join(dir, "logs"), { recursive: true });

	const ended = new Promise<BackgroundJob>((resolve) => {
		end = resolve;
	});

	const job = startBashJob({
		command,
		shell: options.shell,
		cwd: options.cwd ?? dir,
		timeLimitMs: options.timeLimitMs,
		logPathFor: (id) => join(dir, "logs", `${id}.log`),
		onEnd: end,
		processTools: options.processTools ?? patientTools,
		logSizeLimitBytes: options.logSizeLimitBytes,
		records: options.records,
		armTimeLimit: options.armTimeLimit,
		onOperatorCleanup: options.onOperatorCleanup,
	});

	return { dir, job, ended };
}

async function drainQueuedCallbacks() {
	await new Promise((resolve) => setImmediate(resolve));
	await new Promise((resolve) => setImmediate(resolve));
}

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

const LEAVES_SLEEPER = `${LONG_COMMAND} & echo $! > child.pid; exit 0`;

const LEAVES_HELD = "(until [ -e release ]; do sleep 0.01; done) & echo $! > child.pid; exit 0";

function releaseLeftover(dir: string) {
	writeFileSync(join(dir, "release"), "");
}

function heldTimeLimit() {
	let fire: (() => void) | undefined;
	let armed = false;

	const armTimeLimit: TimeLimitArmer = (onLimit) => {
		fire = onLimit;
		armed = true;

		return {
			clear: () => {
				armed = false;
			},
		};
	};

	return {
		armTimeLimit,
		fireIfArmed: () => {
			if (armed) fire?.();
		},
	};
}

function guardOf(group: number | undefined) {
	const listed = spawnSync("ps", ["-A", "-o", "pid=,pgid=,args="], { encoding: "utf8" }).stdout;

	const guard = listed
		.split("\n")
		.map((line) => /^\s*(\d+)\s+(\d+)\s.* pi-job-guard$/.exec(line))
		.find((row) => Number(row?.[2]) === group);

	return guard ? Number(guard[1]) : undefined;
}

async function grandchildPid(dir: string) {
	const pidFile = join(dir, "child.pid");
	const writtenPid = () => (existsSync(pidFile) ? readFileSync(pidFile, "utf8").trim() : "");

	await eventually(() => writtenPid() !== "", "the grandchild's pid file");

	return Number(writtenPid());
}

void describe("background jobs", () => {
	afterEach(async () => {
		await endStartedJobs();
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
		assert.equal(end.logCuts, 0);
		assert.equal(runningJobCount(), 0);
		assert.equal(findJob(job.id)?.state, "exited");
	});

	void it("tells output listeners when a running job's log grows, and when it last printed (jobs in subagent_status)", async (t) => {
		let heard = 0;
		const unsubscribe = subscribeJobOutput(() => heard++);
		t.after(unsubscribe);

		const { dir, job, ended } = started(
			"echo first; until [ -e go ]; do sleep 0.02; done; echo second; until [ -e end ]; do sleep 0.02; done",
		);

		await eventually(() => heard >= 1, "the first output to be noted");
		const firstAt = job.outputAt;

		assert.ok(firstAt !== undefined && firstAt >= job.startedAt);
		writeFileSync(join(dir, "go"), "");
		await eventually(() => heard >= 2, "the second output to be noted");
		assert.ok((job.outputAt ?? 0) >= (firstAt ?? 0));
		writeFileSync(join(dir, "end"), "");
		await ended;
	});

	void it("stop ends the job's whole process group and reports it as stopped", async () => {
		const { dir, job, ended } = started(`${LONG_COMMAND} & echo $! > child.pid; wait`);
		const grandchild = await grandchildPid(dir);

		assert.ok(isLive(grandchild), "the grandchild runs");
		assert.equal(stopJob(job.id)?.id, job.id);
		const end = await ended;

		assert.equal(end.state, "stopped");
		await eventually(() => !isLive(grandchild), "the grandchild to end");
		assert.equal(stopJob(job.id)?.state, "stopped", "a second stop of an ended job changes nothing");
		assert.equal(stopJob("j-0000"), undefined);
	});

	void it(
		"the SIGKILL escalation reaches a grandchild that ignores SIGTERM after the shell has exited",
		onStopClock(async (clock) => {
			const { dir, job, ended } = started(TERM_IMMUNE_GRANDCHILD);
			const grandchild = await grandchildPid(dir);

			stopJob(job.id);
			const end = await ended;

			assert.equal(end.state, "stopped");
			clock.tick(JOB_STOP_ESCALATION_MS - 1);
			assert.ok(isLive(grandchild), "SIGTERM did not end the grandchild");
			clock.tick(1);
			await eventually(() => !isLive(grandchild), "the escalation to end the grandchild");
		}),
	);

	void it("a shell ended by a signal from outside reports the signal and no exit code", async () => {
		const { job, ended } = started(LONG_COMMAND);

		assert.ok(job.pid !== undefined);
		process.kill(job.pid, "SIGKILL");
		const end = await ended;

		assert.equal(end.state, "exited");
		assert.equal(end.exitCode, null);
		assert.equal(end.signal, "SIGKILL");
	});

	void it(
		"a scan that never answers delays neither the SIGKILL nor the return, and the job is reported as not seen stopped",
		onStopClock(async (clock) => {
			const { dir, job } = started(TERM_IMMUNE_GRANDCHILD, { processTools: stalledTools });
			const grandchild = await grandchildPid(dir);

			stopJob(job.id);
			await drainQueuedCallbacks();
			clock.tick(JOB_STOP_ESCALATION_MS - 1);
			assert.ok(isLive(grandchild), "SIGTERM did not end the grandchild");
			clock.tick(1);
			await eventually(() => !isLive(grandchild), "the escalation to end the grandchild");
			let returned = false;

			const stopping = stopAllJobs().finally(() => {
				returned = true;
			});

			clock.tick(STOP_VERDICT_MS - JOB_STOP_ESCALATION_MS - 1);
			await drainQueuedCallbacks();
			assert.equal(returned, false, "the stop waits for the scan until its deadline");
			clock.tick(1);
			assert.deepEqual(
				(await stopping).map((entry) => entry.id),
				[job.id],
				"without a scan's answer the stop cannot confirm the group stopped",
			);
		}),
	);

	void it(
		"an agent's own stop ends the job only after the group stop's verdict, and records whether the group was seen stopped",
		onStopClock(async (clock) => {
			const clean = started(LONG_COMMAND);
			const stalled = started(TERM_IMMUNE_GRANDCHILD, { processTools: stalledTools });
			const grandchild = await grandchildPid(stalled.dir);

			stopJob(clean.job.id, { by: "agent" });
			const cleanEnd = await clock.runUntilSettled(clean.ended);

			assert.deepEqual([cleanEnd.state, cleanEnd.agentStop], ["stopped", "seen-stopped"]);
			stopJob(stalled.job.id, { by: "agent" });
			await eventually(() => stalled.job.exitCode !== undefined, "the shell's exit");
			clock.tick(JOB_STOP_ESCALATION_MS);
			await eventually(() => !isLive(grandchild), "the escalation to end the grandchild");
			assert.equal(stalled.job.state, "running", "the verdict is still out");
			clock.tick(STOP_VERDICT_MS - JOB_STOP_ESCALATION_MS);
			const stalledEnd = await stalled.ended;

			assert.deepEqual([stalledEnd.state, stalledEnd.agentStop], ["stopped", "not-seen-stopped"]);
		}),
	);

	void it("a time limit stops the job and reports it as timed out", async () => {
		const { job, ended } = started(LONG_COMMAND, { timeLimitMs: 200 });
		const end = await ended;

		assert.equal(end.state, "timed-out");
		assert.ok(job.pid !== undefined && !isLive(job.pid));
	});

	for (const [what, start] of [
		["working directory", () => started("true", { cwd: "/nonexistent/background-jobs" })],
		["shell", () => started("true", { shell: "/nonexistent/background-jobs/bash" })],
	] as const) {
		void it(`a command whose ${what} is missing fails with the reason, and the failure is reported`, async () => {
			const { job, ended } = start();
			const end = await ended;

			assert.equal(end.id, job.id);
			assert.equal(end.state, "failed");
			assert.match(end.error ?? "", /ENOENT/);
			assert.equal(runningJobCount(), 0);
		});
	}

	void it("reports the end before it notifies subscribers, so a hold that ends at a running count of zero finds the report queued", async () => {
		const seen: Array<{ at: "end" | "change"; running: number }> = [];
		const unsubscribe = subscribeJobs(() => seen.push({ at: "change", running: runningJobCount() }));
		const dir = createTestDir();

		const job = startBashJob({
			command: "true",
			cwd: dir,
			logPathFor: (id) => join(dir, `${id}.log`),
			onEnd: () => seen.push({ at: "end", running: runningJobCount() }),
		});

		await jobsReach(() => findJob(job.id)?.state === "exited");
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

		const job = startBashJob({
			command: "true",
			cwd: dir,
			logPathFor: (id) => {
				offered.push(id);

				if (offered.length === 1) writeFileSync(join(dir, `${id}.log`), "old output\n");

				return join(dir, `${id}.log`);
			},
			onEnd: () => {},
		});

		assert.equal(offered.length, 2);
		assert.notEqual(job.id, offered[0]);
		assert.equal(job.id, offered[1]);
	});

	void it(
		"stopAllJobs stops every running job, returns once their process groups are gone, and forgets every job",
		onStopClock(async (clock) => {
			const done = started("true");
			const immune = started(TERM_IMMUNE_GRANDCHILD);
			const grandchild = await grandchildPid(immune.dir);

			await done.ended;
			let returned = false;

			const stopping = stopAllJobs().finally(() => {
				returned = true;
			});

			assert.equal((await immune.ended).state, "stopped");
			clock.tick(JOB_STOP_ESCALATION_MS - 1);
			await drainQueuedCallbacks();
			assert.ok(isLive(grandchild), "the grandchild ignores SIGTERM");
			assert.equal(returned, false, "the stop waits for the TERM-immune grandchild");
			clock.tick(1);
			await eventually(() => !isLive(grandchild), "the escalation to end the grandchild");
			assert.deepEqual(await clock.runUntilSettled(stopping), []);
			assert.deepEqual(listJobs(), [], "a new session in this process starts without the old jobs");
			assert.equal(runningJobCount(), 0);
		}),
	);

	void it(
		"stopAllJobs also waits for the group of a job stopped earlier whose shell has already exited",
		onStopClock(async (clock) => {
			const { dir, job, ended } = started(TERM_IMMUNE_GRANDCHILD);
			const grandchild = await grandchildPid(dir);

			stopJob(job.id);
			assert.equal((await ended).state, "stopped", "the shell exited on SIGTERM");
			let returned = false;

			const stopping = stopAllJobs().finally(() => {
				returned = true;
			});

			clock.tick(JOB_STOP_ESCALATION_MS - 1);
			await drainQueuedCallbacks();
			assert.ok(isLive(grandchild), "the grandchild ignored it");
			assert.equal(returned, false, "the pending escalation is awaited");
			clock.tick(1);
			await eventually(() => !isLive(grandchild), "the escalation to end the grandchild");
			assert.deepEqual(await clock.runUntilSettled(stopping), []);
		}),
	);

	void it("a parent that exits right after the awaited stop leaves no process behind (Pi exits after its shutdown handlers)", async (t) => {
		const dir = createTestDir();

		killGroupNamedIn(join(dir, "group.pid"));

		const { stdout } = await promisify(execFile)(
			process.execPath,
			[join(import.meta.dirname, "..", "..", "..", "test", "support", "background-jobs-exiting-parent.ts"), dir],
			{ encoding: "utf8", signal: t.signal },
		);

		const grandchild = Number(/grandchild (\d+)/.exec(stdout)?.[1]);

		assert.ok(grandchild > 0, stdout);
		assert.match(stdout, /stopped 0/);
		assert.equal(isLive(grandchild), false, "the TERM-immune grandchild is gone when the parent has exited");
	});

	void it("cuts the log of a chatty job at the limit, keeps the job running, and counts the cuts", async () => {
		const { job, ended } = started("while true; do echo line of output; done", { logSizeLimitBytes: 64 * 1024 });

		await jobsReach(() => (findJob(job.id)?.logCuts ?? 0) >= 2);
		assert.equal(job.state, "running", "the job runs on after a cut");
		assert.ok(readFileSync(job.logPath, "utf8").includes(LOG_CUT_MARKER_PREFIX), "the log holds the cut marker");
		stopJob(job.id);
		assert.equal((await ended).state, "stopped");
	});

	void it("keeps capping the log of a writer the command left behind, until that writer is stopped", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });

		const pollCuts = () => {
			t.mock.timers.tick(LOG_SIZE_POLL_MS);

			return findJob(job.id)?.logCuts ?? 0;
		};

		const { job, ended } = started("(while true; do echo left behind; done) & exit 0", {
			logSizeLimitBytes: 64 * 1024,
		});

		t.after(() => {
			if (job.pid !== undefined) spawnSync("kill", ["-KILL", "--", `-${job.pid}`]);
		});

		const end = await ended;

		assert.equal(end.state, "exited");
		assert.equal(end.exitCode, 0);
		assert.equal(end.leftovers?.kind, "processes", "the writer is a leftover");
		const cutsAtEnd = end.logCuts;

		await eventually(() => pollCuts() > cutsAtEnd + 1, "cuts after the shell's exit");
		assert.equal(await stopLeftovers(job.id), "signaled");
		await eventually(() => findJob(job.id)?.leftovers === undefined, "the leftover writer to be gone");
		const cutsAfterStop = findJob(job.id)?.logCuts ?? 0;

		t.mock.timers.tick(LOG_SIZE_POLL_MS * 3);
		assert.equal(findJob(job.id)?.logCuts, cutsAfterStop, "no cut once the writer is gone");
	});

	void it("never cuts the log of a command that has ended while the exit scan runs: its last lines are in the exit message", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const gated = gatedTools();

		const { job, ended } = started("head -c 200000 /dev/zero | tr '\\0' x; echo; echo last line", {
			logSizeLimitBytes: 64 * 1024,
			processTools: gated.loader,
		});

		await eventually(() => gated.listings() === 1, "the exit scan's listing");
		t.mock.timers.tick(LOG_SIZE_POLL_MS * 3);
		gated.open();
		assert.equal((await ended).logCuts, 0);
		assert.match(readFileSync(job.logPath, "utf8"), /\nlast line\n$/);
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
		await eventually(() => !isLive(sleeper), "the leftover to end");
		await eventually(() => findJob(job.id)?.leftovers === undefined, "the leftovers to be forgotten");
		assert.equal(await stopLeftovers(job.id), "none");
	});

	void it("a leftover that ended by itself is found gone at the next stop, without a signal to its reused group id", async () => {
		const { dir, job, ended } = started(LEAVES_HELD);
		const end = await ended;
		const leftover = await grandchildPid(dir);

		assert.equal(end.leftovers?.kind, "processes");
		releaseLeftover(dir);
		await eventually(() => !isLive(leftover), "the released leftover to end");
		assert.equal(await stopLeftovers(job.id), "gone");
		assert.equal(findJob(job.id)?.leftovers, undefined);
		assert.equal(await refreshLeftovers(job.id), undefined);
	});

	void it("a plain command reports no leftovers, and so does one whose group holds only a zombie", async () => {
		const plain = await started("true").ended;

		assert.equal(plain.leftovers, undefined);

		const zombieOnly = started(
			"perl -e 'my $c = fork; if ($c == 0) { select(undef, undef, undef, 0.05); exit 0 } setpgrp(0, 0); " +
				"select(undef, undef, undef, 0.01) until `ps -o stat= -p $c` =~ /Z/; " +
				'open(my $f, ">", "ready"); close $f; sleep 600\' & echo $! > perl.pid; ' +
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

	void it("a timeout still stops the command when loading process tools fails", async () => {
		const limit = heldTimeLimit();

		const { ended } = started(LONG_COMMAND, {
			processTools: unavailableTools,
			timeLimitMs: 1000,
			armTimeLimit: limit.armTimeLimit,
		});

		limit.fireIfArmed();
		assert.equal((await ended).state, "timed-out");
		await stopAllJobs();
	});

	for (const [failure, processTools] of [
		["reading ps", failingTools],
		["loading process tools", unavailableTools],
	] as const) {
		void it(`reports the exit without signaling unconfirmed processes when ${failure} fails`, async () => {
			const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools });
			const sleeper = await grandchildPid(dir);

			try {
				const result = await ended;
				assert.equal(result.exitCode, 0);
				assert.deepEqual(result.leftovers, { kind: "unconfirmed" });
				assert.deepEqual(await refreshLeftovers(job.id), { kind: "unconfirmed" });
				assert.equal(await stopLeftovers(job.id), "unconfirmed");
				assert.ok(isLive(sleeper), "nothing was signaled");
			} finally {
				process.kill(sleeper, "SIGKILL");
			}
		});
	}

	void it("the time limit does not fire during the exit scan: the command's own exit is its end", async () => {
		const held = heldTools();
		const limit = heldTimeLimit();

		const { dir, job, ended } = started(LEAVES_SLEEPER, {
			timeLimitMs: 300,
			processTools: held.loader,
			armTimeLimit: limit.armTimeLimit,
		});

		const sleeper = await grandchildPid(dir);

		try {
			await eventually(() => held.pending.length === 1, "the exit scan's listing");
			limit.fireIfArmed();
			await held.release();
			const end = await ended;

			assert.equal(end.state, "exited");
			assert.equal(end.exitCode, 0);
			assert.equal(end.leftovers?.kind, "processes");
			await drainQueuedCallbacks();
			assert.equal(held.pending.length, 0, "no stop of what the command left behind was started");
			assert.ok(isLive(sleeper), "the time limit of the command did not reach what it left behind");
		} finally {
			process.kill(sleeper, "SIGKILL");
		}

		assert.equal(findJob(job.id)?.state, "exited");
	});

	void it("an operator's stop during the exit scan whose cleanup report fails says so on stderr, rejects nothing and keeps the command's own exit", async () => {
		const gated = gatedTools();
		let rejections = 0;

		const onRejection = () => {
			rejections++;
		};

		const errors = mock.method(console, "error");

		process.on("unhandledRejection", onRejection);

		const { dir, job, ended } = started(LEAVES_SLEEPER, {
			processTools: gated.loader,
			onOperatorCleanup: () => {
				throw new Error("the session's sink has closed");
			},
		});

		const sleeper = await grandchildPid(dir);

		try {
			await eventually(() => gated.listings() === 1, "the exit scan's listing");
			stopJob(job.id, { by: "operator", wake: true });
			gated.open();
			await eventually(() => !isLive(sleeper), "the stop to reach the leftover");
			await eventually(() => errors.mock.callCount() === 1, "the reported failure");
			await drainQueuedCallbacks();

			assert.match(String(errors.mock.calls[0]?.arguments[0]), /could not be reported: the session's sink has closed/);
			assert.equal(rejections, 0);
			assert.equal((await ended).exitCode, 0);
		} finally {
			process.off("unhandledRejection", onRejection);
			errors.mock.restore();

			if (isLive(sleeper)) process.kill(sleeper, "SIGKILL");
		}
	});

	void it(
		"the session's end ends what an ended command left behind, also a process that ignores SIGTERM, and its crash record goes",
		onStopClock(async (clock) => {
			const dir = createTestDir();
			const { store, written } = recordStore(dir);

			const { ended } = started(`${LONG_COMMAND} & echo $! > polite.pid; ${TERM_IMMUNE_LEFTOVER}`, {
				dir,
				records: store,
			});

			const immune = await grandchildPid(dir);

			assert.equal((await ended).leftovers?.kind, "processes");
			const polite = Number(readFileSync(join(dir, "polite.pid"), "utf8").trim());

			assert.ok(isLive(polite) && isLive(immune), "both run on while the session lasts");
			assert.deepEqual(await clock.runUntilSettled(stopAllJobs()), []);
			assert.deepEqual([isLive(polite), isLive(immune)], [false, false]);
			assert.equal(existsSync(written[0]), false);
		}),
	);

	void it("the session's end during an exit scan ends what the command left behind, and the late report goes nowhere", async () => {
		const gated = gatedTools();
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: gated.loader });
		const sleeper = await grandchildPid(dir);

		await eventually(() => gated.listings() === 1, "the exit scan's listing");
		assert.equal(findJob(job.id)?.exitCode, 0, "the shell's exit is recorded");
		const stopping = stopAllJobs();

		await eventually(() => !isLive(sleeper), "the leftover to end without the scan's answer");
		gated.open();
		const end = await ended;

		assert.equal(end.state, "exited");
		assert.equal(end.stoppedBySessionEnd, true, "a report after the session's end reaches nobody");
		assert.deepEqual(await stopping, []);
		assert.deepEqual(listJobs(), []);
	});

	void it(
		"a stop whose processes end on SIGTERM is complete before the SIGKILL is due, and nothing stays in the group",
		onStopClock(async (clock) => {
			const { job } = started(LONG_COMMAND);

			await eventually(() => guardOf(job.pid) !== undefined, "the job's guard");
			let stopped = false;
			const isStopped = () => stopped;

			const stopping = stopAllJobs().finally(() => {
				stopped = true;
			});

			for (let waited = 0; waited < JOB_STOP_ESCALATION_MS - STOP_POLL_MS && !isStopped(); waited += STOP_POLL_MS) {
				clock.tick(STOP_POLL_MS);
				// oxlint-disable-next-line no-await-in-loop -- the stop's poll reads ps between two ticks.
				await eventually(() => isStopped() || !isLive(job.pid ?? 0), "the command to end");
				// oxlint-disable-next-line no-await-in-loop -- as above.
				await psWithoutTimeLimit(["-A", "-o", "pid="]);
			}

			assert.equal(isStopped(), true);
			assert.deepEqual(await stopping, []);
			await eventually(() => job.pid !== undefined && !groupExists(job.pid), "the guard to leave the group");
		}),
	);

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
		await eventually(() => !existsSync(written[1]), "the record to go once the group is seen gone");
		const leftovers = started(LEAVES_SLEEPER, { dir, records: store });
		const sleeper = await grandchildPid(dir);

		try {
			await leftovers.ended;
			assert.equal(existsSync(written[2]), true, "the record lives while a process of the job lives");
			assert.equal(await stopLeftovers(leftovers.job.id), "signaled");
			await eventually(() => !existsSync(written[2]), "the record to go with the leftover");
		} finally {
			if (isLive(sleeper)) process.kill(sleeper, "SIGKILL");
		}

		const brief = started(LEAVES_HELD, { dir, records: store });

		await brief.ended;
		assert.equal(existsSync(written[3]), true);
		releaseLeftover(dir);
		await eventually(
			() => !isLive(Number(readFileSync(join(dir, "child.pid"), "utf8").trim())),
			"the released leftover to end",
		);
		assert.equal(await refreshLeftovers(brief.job.id), undefined);
		assert.equal(existsSync(written[3]), false, "a look that finds the leftovers gone removes the record");
	});

	void it(
		"keeps the crash record of a stop that was not seen complete, so the next session start can find the group",
		onStopClock(async (clock) => {
			const dir = createTestDir();
			const { store, written } = recordStore(dir);
			const { job } = started(TERM_IMMUNE_GRANDCHILD, { dir, records: store, processTools: stalledTools });
			const grandchild = await grandchildPid(dir);

			stopJob(job.id);
			await drainQueuedCallbacks();
			clock.tick(JOB_STOP_ESCALATION_MS);
			await eventually(() => !isLive(grandchild), "the escalation to end the grandchild");
			assert.deepEqual(
				(await clock.runUntilSettled(stopAllJobs())).map((entry) => entry.id),
				[job.id],
			);
			assert.equal(existsSync(written[0]), true, "an unproven stop keeps its record");
		}),
	);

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
			await eventually(() => held.pending.length === 1, "the exit scan's listing");
			await held.release();
			assert.equal((await ended).leftovers?.kind, "processes");
			const stopping = stopLeftovers(job.id);

			await eventually(() => held.pending.length === 1, "the stop's listing");
			await held.release();
			assert.equal(await stopping, "signaled");
			const refreshing = refreshLeftovers(job.id);

			await eventually(() => held.pending.length === 1, "the status's listing");
			held.openStopGate();
			await eventually(() => findJob(job.id)?.leftovers === undefined, "the cleanup to clear the leftovers");
			await held.release();
			assert.equal(await refreshing, undefined);
		} finally {
			if (isLive(grandchild)) process.kill(grandchild, "SIGKILL");
		}
	});

	for (const guard of ["alive", "killed"] as const) {
		void it(`with the job's guard ${guard}, a successor of a leftover that exited ${guard === "alive" ? "is still the job's: named and stopped" : "is unconfirmed: kept, never signaled"}`, async () => {
			const { dir, job, ended } = started(
				`bash -c 'until [ -e go ]; do sleep 0.01; done; ${LONG_COMMAND} & echo $! > successor.pid' & echo $! > child.pid; exit 0`,
			);

			const end = await ended;
			const a = await grandchildPid(dir);
			const recorded = end.leftovers?.kind === "processes" ? end.leftovers.members.map((member) => member.pid) : [];

			assert.ok(recorded.includes(a), `A among the recorded leftovers: ${recorded.join(", ")}`);
			const guardPid = guardOf(job.pid);

			assert.ok(guardPid !== undefined && !recorded.includes(guardPid), "the guard is no leftover");

			if (guard === "killed") process.kill(guardPid, "SIGKILL");
			writeFileSync(join(dir, "go"), "");
			await eventually(() => existsSync(join(dir, "successor.pid")), "the successor");
			await eventually(() => recorded.every((pid) => !isLive(pid)), "the recorded leftovers to end");
			const b = Number(readFileSync(join(dir, "successor.pid"), "utf8").trim());

			assert.ok(!recorded.includes(b) && isLive(b), "B was started after the scan");

			if (guard === "alive") {
				const now = await refreshLeftovers(job.id);

				assert.deepEqual(now?.kind === "processes" ? now.members.map((member) => member.pid) : undefined, [b]);
				assert.equal(await stopLeftovers(job.id), "signaled");
				await eventually(() => !isLive(b), "the successor to end");

				return;
			}

			assert.deepEqual(await refreshLeftovers(job.id), { kind: "unconfirmed" });
			assert.equal(await stopLeftovers(job.id), "unconfirmed");
			assert.deepEqual(
				(await stopAllJobs()).map((entry) => entry.id),
				[job.id],
				"the session's end cannot prove the group either",
			);
			assert.ok(isLive(b), "an unproven group is never signaled");
		});
	}

	void it("a stop during the exit scan signals nothing until the scan has proven what the command left behind", async () => {
		const held = heldTools();
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: held.loader });
		const sleeper = await grandchildPid(dir);

		await eventually(() => held.pending.length === 1, "the exit scan's listing");
		assert.equal(findJob(job.id)?.exitCode, 0, "the shell has exited");
		stopJob(job.id);
		await drainQueuedCallbacks();
		assert.equal(held.pending.length, 1, "no stop of the group was started");
		assert.ok(isLive(sleeper), "no signal on the group number alone");
		await held.release();
		const end = await ended;

		assert.equal(end.state, "exited", "the command exited by itself; the stop ends only what it left behind");
		assert.equal(end.exitCode, 0);
		assert.equal(end.leftovers?.kind, "processes");
		await eventually(() => held.pending.length === 1, "the deferred stop's listing");
		await held.release();
		await eventually(() => !isLive(sleeper), "the proven leftover to be stopped");
	});

	void it("a stop during an exit scan that cannot read the group signals nothing at all", async () => {
		const held = heldTools();
		const { dir, job, ended } = started(LEAVES_SLEEPER, { processTools: held.loader });
		const sleeper = await grandchildPid(dir);

		try {
			await eventually(() => held.pending.length === 1, "the exit scan's listing");
			stopJob(job.id);
			held.fail();
			const end = await ended;

			assert.equal(end.state, "exited");
			assert.deepEqual(end.leftovers, { kind: "unconfirmed" });
			await drainQueuedCallbacks();
			assert.ok(isLive(sleeper), "an unconfirmed group is never signaled");
			assert.equal(held.pending.length, 0, "no stop was attempted");
		} finally {
			process.kill(sleeper, "SIGKILL");
		}
	});

	void it("a report that throws is said on stderr, and the job still ends for its subscribers", async () => {
		const dir = createTestDir();
		const errors = mock.method(console, "error");
		const changes: number[] = [];
		const unsubscribe = subscribeJobs(() => changes.push(runningJobCount()));

		try {
			const job = startBashJob({
				command: "true",
				cwd: dir,
				logPathFor: (id) => join(dir, `${id}.log`),
				onEnd: () => {
					throw new Error("the sink is gone");
				},
			});

			await jobsReach(() => findJob(job.id)?.state === "exited");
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
