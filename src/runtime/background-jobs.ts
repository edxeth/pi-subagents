import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname } from "node:path";
import type { ProcessGroupInspector } from "./process-group-liveness.ts";

/**
 * Background jobs: the shell commands `background_command` starts for a
 * session (`src/tools/background-command.ts`; ADR 0007). A job runs detached
 * in its own process group, with its output in a log file, so the tool call
 * that started it returns at once and the session reaches its next tool
 * boundary, where its children's messages are delivered. Pi delivers a steer
 * only after the whole tool batch returns, so a long foreground command keeps
 * a parent from answering its children until the command ends (ADR 0006,
 * "Delivery by receiver state").
 *
 * The registry outlives one evaluation of this module, like
 * `outstanding-work.ts`: Pi's `/reload` evaluates every module afresh but
 * keeps the process, and a job keeps running through it. Each entry keeps the
 * closures of the evaluation that spawned the job (its stop, its end), so a
 * later evaluation stops and awaits a job it did not start. The listeners of a
 * job's process are attached once, at its start.
 *
 * A job ends in one of four ways, each reported once through `onEnd`:
 * `exited` (the command ended by itself), `stopped` (`stopJob` or the
 * session's end), `timed-out` (its time limit), `failed` (it could not
 * start). The report comes before the subscribers hear of the end: a hold that
 * ends when the running count reaches zero (`durable-turn.ts`) finds the
 * report queued, as it does a child's report.
 *
 * A stop signals the job's process group: SIGTERM now, then SIGKILL at the
 * escalation when the group may still have a live member, whether or not the
 * shell has exited by then, so a descendant that ignores SIGTERM ends too.
 * The stop is done when the group is gone or holds only zombies (members
 * that exited but were not reaped yet, which no signal removes;
 * `process-group-liveness.ts`, reached through a dynamic import so this
 * module stays typebox-free), or when the confirmation after the SIGKILL has
 * passed (`cleanup`); the shell's exit alone ends the job's record, not the
 * stop. Descendants that leave the group (`setsid`), and processes left
 * behind when the command exits by itself, are the command's own: the job's
 * end is the shell's exit. A session end awaits every pending stop and then
 * forgets the jobs (`stopAllJobs`): Pi's print mode exits the process right
 * after the shutdown handlers, so a timer alone could not escalate, and the
 * next session in the process (`/new`, `/resume`) starts without them.
 *
 * The process handle is referenced on purpose: a `pi -p` parent's run stays
 * open while a job runs (`durable-turn.ts`), and the handle is what keeps the
 * Node process alive meanwhile. The time-limit timer is unreferenced; a stop's
 * polls are referenced, so an awaited stop completes when nothing else keeps
 * the loop alive.
 *
 * Typebox-free and Pi-free: `durable-turn.ts` in the child extension graph
 * reads the count.
 */

export type JobState = "running" | "exited" | "stopped" | "timed-out" | "failed";

export interface BackgroundJob {
	id: string;
	command: string;
	cwd: string;
	logPath: string;
	/** Undefined when the process could not be spawned. */
	pid?: number;
	startedAt: number;
	endedAt?: number;
	state: JobState;
	/** The command's exit code when it exited by itself; null when a signal ended it. */
	exitCode?: number | null;
	/** The signal that ended the shell when `exitCode` is null: a stop's own SIGTERM or SIGKILL, or one from outside. */
	signal?: NodeJS.Signals;
	/** Why the job could not start (`failed`). */
	error?: string;
	/** Stopped by `stopAllJobs` at the session's end: nobody reads its report. */
	stoppedBySessionEnd?: true;
}

export interface StartJobOptions {
	command: string;
	cwd: string;
	/**
	 * The log file for a job id; its folder is created. The log is created
	 * exclusively: when it exists (a resumed session in a new process files
	 * its jobs in the same folder), another id is drawn.
	 */
	logPathFor: (id: string) => string;
	/** Stops the job when it runs this long. */
	timeoutMs?: number;
	/** Called once, when the job has ended, with its final record. */
	onEnd: (job: BackgroundJob) => void;
	/** Tests only: the inspector a stop of this job uses instead of the `ps`-backed one. */
	inspector?: StopInspector;
}

interface JobEntry {
	job: BackgroundJob;
	/** Stop a running job with the end state its report names; a second call changes nothing. */
	stop: (state: "stopped" | "timed-out") => void;
	/** Settles with the end report. */
	ended: Promise<BackgroundJob>;
	/** The stop in progress, once one began: settles with whether the group was seen gone. */
	cleanup?: Promise<boolean>;
}

interface JobRegistry {
	entries: Map<string, JobEntry>;
	listeners: Set<() => void>;
}

declare global {
	/** Versioned like `piSubagentsOutstandingWorkV1`. */
	var piSubagentsBackgroundJobsV1: JobRegistry | undefined;
}

const registry = (globalThis.piSubagentsBackgroundJobsV1 ??= { entries: new Map(), listeners: new Set() });

/** SIGKILL follows SIGTERM after this long, as for a background child (`shutdown.ts`). */
export const STOP_ESCALATION_MS = 2000;

/** After the SIGKILL, how long a stop waits for the group to go before it gives up on a job. */
const STOP_CONFIRMATION_MS = 500;

/** How often a stop looks at the group between scans. */
const GROUP_POLL_MS = 50;

/** The last bytes of a log a tail reads; a line count applies within them. */
const LOG_TAIL_BYTES = 64 * 1024;

/** Hex characters in a job id: short for the model, and distinct across the processes that share a session. */
const ID_BYTES = 2;

/** Draws before `startJob` gives up on a free log name. */
const ID_DRAWS = 8;

/** Pi's own choice on Unix (`utils/shell.js`): `/bin/bash`, else `bash` from PATH. Windows is not a target of this package. */
function shellPath(): string {
	return existsSync("/bin/bash") ? "/bin/bash" : "bash";
}

function notify(): void {
	for (const listener of registry.listeners) listener();
}

/** Signal the job's process group; the group is gone when the signal finds nobody. */
function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

/**
 * The stop of a job's process group after its SIGTERM, with the timing of
 * `background-shutdown.ts`: SIGKILL at the escalation unless the group is
 * already known stopped, and a verdict at a fixed deadline of escalation plus
 * confirmation. Both run on timers, never behind a process-table scan, so a
 * `ps` that answers slowly (its own timeout is 2 s) delays neither the force
 * kill nor the verdict. True when the group is gone or holds only zombies;
 * false when a member may still run at the deadline.
 */
async function stopGroup(pid: number, inspector: ProcessGroupInspector): Promise<boolean> {
	let escalation: ReturnType<typeof setTimeout> | undefined;
	let giveUp: ReturnType<typeof setTimeout> | undefined;

	try {
		escalation = setTimeout(() => {
			if (!inspector.knownStopped(pid)) signalGroup(pid, "SIGKILL");
		}, STOP_ESCALATION_MS);

		const deadline = new Promise<"deadline">((resolve) => {
			giveUp = setTimeout(() => resolve("deadline"), STOP_ESCALATION_MS + STOP_CONFIRMATION_MS);
		});

		while (true) {
			// Polling: each scan follows the previous delay; the timers are referenced so an awaited stop completes on its own.
			// oxlint-disable-next-line no-await-in-loop
			const live = await Promise.race([inspector.mayHaveLiveMembers(pid), deadline]);

			if (live === false) return true;

			if (live === "deadline") return inspector.knownStopped(pid);

			// oxlint-disable-next-line no-await-in-loop
			await Promise.race([new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS)), deadline]);
		}
	} finally {
		clearTimeout(escalation);
		clearTimeout(giveUp);
	}
}

/** The inspector a stop uses; tests inject a slow or scripted process table. */
export type StopInspector = () => Promise<ProcessGroupInspector>;

/** Only a stop loads the inspector: the child extension graph imports this module at startup and must stay typebox-free. */
const loadInspector: StopInspector = async () => {
	const { createProcessGroupInspector } = await import("./process-group-liveness.ts");

	return createProcessGroupInspector();
};

/** A fresh id with an exclusively created log; the open descriptor is the caller's to close. */
interface CreatedLog {
	id: string;
	logPath: string;
	fd: number;
}

function createLog(logPathFor: (id: string) => string): CreatedLog {
	for (let draw = 0; draw < ID_DRAWS; draw++) {
		const id = `j-${randomBytes(ID_BYTES).toString("hex")}`;

		if (registry.entries.has(id)) continue;
		const logPath = logPathFor(id);

		mkdirSync(dirname(logPath), { recursive: true });

		try {
			return { id, logPath, fd: openSync(logPath, "wx") };
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
		}
	}

	throw new Error(`background job: no free log name after ${ID_DRAWS} draws in ${dirname(logPathFor("j-"))}`);
}

/** Start a job: the record is registered and `running` before this returns, and `onEnd` reports its end once. */
export function startJob(options: StartJobOptions): BackgroundJob {
	const { id, logPath, fd } = createLog(options.logPathFor);

	const job: BackgroundJob = {
		id,
		command: options.command,
		cwd: options.cwd,
		logPath,
		startedAt: Date.now(),
		state: "running",
	};

	let child: ChildProcess;

	try {
		child = spawn(shellPath(), ["-c", options.command], {
			cwd: options.cwd,
			detached: true,
			stdio: ["ignore", fd, fd],
			env: process.env,
		});
	} finally {
		closeSync(fd);
	}

	job.pid = child.pid;
	let settle!: (job: BackgroundJob) => void;

	const ended = new Promise<BackgroundJob>((resolve) => {
		settle = resolve;
	});

	/** The end a stop or the time limit chose; the exit event reports it. */
	let chosenEnd: "stopped" | "timed-out" | undefined;
	let timeout: ReturnType<typeof setTimeout> | undefined;

	const end = (state: Exclude<JobState, "running">) => {
		if (job.state !== "running") return;

		if (timeout) clearTimeout(timeout);
		job.state = state;
		job.endedAt = Date.now();
		// The report before the notification: a hold that ends at a running count of zero finds it queued.
		options.onEnd(job);
		notify();
		settle(job);
	};

	const entry: JobEntry = { job, ended, stop: () => {} };

	entry.stop = (state) => {
		if (job.state !== "running" || chosenEnd) return;
		chosenEnd = state;

		if (child.pid === undefined) return;
		const pid = child.pid;

		signalGroup(pid, "SIGTERM");
		// The shell may exit at once while a descendant that ignored SIGTERM stays in its group: escalate on the
		// group, not on the shell, and stay until the group is gone or the SIGKILL has had its confirmation.
		entry.cleanup = (options.inspector ?? loadInspector)().then((inspector) => stopGroup(pid, inspector));
	};

	// A spawn failure (a missing shell or cwd): no exit event follows.
	child.on("error", (error) => {
		job.error = error.message;
		end("failed");
	});

	child.on("exit", (code, signal) => {
		job.exitCode = code;

		if (signal !== null) job.signal = signal;
		end(chosenEnd ?? "exited");
	});

	if (options.timeoutMs !== undefined) {
		timeout = setTimeout(() => entry.stop("timed-out"), options.timeoutMs);
		timeout.unref();
	}

	registry.entries.set(id, entry);
	notify();

	return job;
}

/** Stop a running job; returns its record, or undefined for an unknown id. An ended job is left as it is. */
export function stopJob(id: string): BackgroundJob | undefined {
	const entry = registry.entries.get(id);

	entry?.stop("stopped");

	return entry?.job;
}

export function findJob(id: string): BackgroundJob | undefined {
	return registry.entries.get(id)?.job;
}

/** Every job of this process, in start order. */
export function listJobs(): BackgroundJob[] {
	return [...registry.entries.values()].map((entry) => entry.job);
}

export function runningJobCount(): number {
	let count = 0;

	for (const { job } of registry.entries.values()) if (job.state === "running") count++;

	return count;
}

/** Observe starts and ends of jobs. */
export function subscribeJobs(listener: () => void): () => void {
	registry.listeners.add(listener);

	return () => {
		registry.listeners.delete(listener);
	};
}

/**
 * The session ends: stop every running job, wait for every stop in progress
 * (also the ones a stop or a time limit began earlier), and forget the jobs.
 * Returns the jobs whose group was not seen stopped: SIGKILL was sent and
 * the confirmation passed with a member that may still run. Awaited from the extension's real-exit shutdown path,
 * never on a `/reload`.
 */
export async function stopAllJobs(): Promise<BackgroundJob[]> {
	const entries = [...registry.entries.values()];

	for (const entry of entries) {
		if (entry.job.state !== "running") continue;
		entry.job.stoppedBySessionEnd = true;
		entry.stop("stopped");
	}

	const gone = await Promise.all(entries.map((entry) => entry.cleanup ?? Promise.resolve(true)));

	registry.entries.clear();

	return entries.flatMap((entry, index) => (gone[index] ? [] : [entry.job]));
}

/** The end of a log: its last lines, and whether it has content before them. */
export interface LogTail {
	lines: string[];
	more: boolean;
}

/**
 * The last `lines` lines of a log, read from its last 64 KiB; `more` says
 * the log has content before them. A line the window cuts is left out.
 */
export function readLogTail(logPath: string, lines: number): LogTail {
	if (!existsSync(logPath)) return { lines: [], more: false };
	const size = statSync(logPath).size;
	const start = Math.max(0, size - LOG_TAIL_BYTES);
	const buffer = Buffer.alloc(size - start);
	const fd = openSync(logPath, "r");

	try {
		readSync(fd, buffer, 0, buffer.length, start);
	} finally {
		closeSync(fd);
	}

	const text = buffer.toString("utf8").replace(/\n$/, "");
	const all = text.length === 0 ? [] : text.split("\n");

	// The window starts inside a line: that line is cut, so it is dropped.
	if (start > 0) all.shift();

	return { lines: all.slice(-lines), more: start > 0 || all.length > lines };
}
