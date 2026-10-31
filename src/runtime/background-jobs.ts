import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import {
	groupExists,
	holdsRecordedMember,
	type Leftovers,
	liveMembers,
	loadProcessTools,
	type ProcessTools,
	type ProcessToolsLoader,
	scanLeftovers,
	signalGroup,
	stopGroup,
} from "./background-job-group.ts";
import { LOG_SIZE_LIMIT_BYTES, openNewLog, watchLogSize } from "./background-job-log.ts";

export {
	type Leftovers,
	type ProcessTools,
	type ProcessToolsLoader,
	STOP_ESCALATION_MS,
} from "./background-job-group.ts";

/**
 * Background jobs: the shell commands `background_command` starts for a
 * session (`src/tools/background-command.ts`; ADR 0007). A job runs detached
 * in its own process group, with its output in a log file
 * (`background-job-log.ts`), so the tool call that started it returns at
 * once and the session reaches its next tool boundary, where its children's
 * messages are delivered. Pi delivers a steer only after the whole tool batch
 * returns, so a long foreground command keeps a parent from answering its
 * children until the command ends (ADR 0006, "Delivery by receiver state").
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
 * The job's end is its shell's exit. When the shell exits by itself, the exit
 * scan looks at its process group once before the end is reported: the
 * processes the command left running there are the job's leftovers, named in
 * the report with their births (pid and start time), so a later
 * `stopLeftovers` signals the group only while one of them is still there.
 * A process group id is a number the kernel reuses once the group is gone, so
 * a recorded member is the proof that the group is still the job's. A
 * process that left the group (`setsid`) cannot be seen from it. The scan
 * is asynchronous (one `ps`), and the command's own exit is frozen when it
 * happens: its exit code is recorded and its time limit is cleared at the
 * exit event; a stop during the scan waits for it and then goes through
 * `stopLeftovers`, so the group is signaled only on a recorded member, never
 * on its number alone; and the session's end neither waits for the scan nor
 * stops the leftovers (they are the command's own, ADR 0007 item 4).
 *
 * A stop signals the job's process group: SIGTERM now, then SIGKILL at the
 * escalation when the group may still have a live member, whether or not the
 * shell has exited by then, so a descendant that ignores SIGTERM ends too.
 * The stop is done when the group is gone or holds only zombies (members
 * that exited but were not reaped yet, which no signal removes;
 * `process-group-liveness.ts`, reached through a dynamic import so this
 * module stays typebox-free), or when the confirmation after the SIGKILL has
 * passed (`cleanup`); the shell's exit alone ends the job's record, not the
 * stop. A session end awaits every pending stop and then forgets the jobs
 * (`stopAllJobs`): Pi's print mode exits the process right after the
 * shutdown handlers, so a timer alone could not escalate, and the next session
 * in the process (`/new`, `/resume`) starts without them.
 *
 * The crash record (`records`; `background-job-records.ts`) is written once
 * the process is known and removed once its processes are known gone: at the
 * command's own exit when nothing is left in its group, when a stop has seen
 * the group gone, or when a later look finds the leftovers gone. An unproven
 * stop keeps it, and so do live leftovers, so the sweep at the next session
 * start finds the group again and the retention leaves their log. A record
 * that cannot be written or removed is noted on the job (`recordError`) and
 * changes nothing else: the job is registered and runs.
 *
 * A report that throws (`onEnd`) is said on stderr and changes nothing
 * else: the end is an event handler, where a throw would end the whole Pi
 * process, and the registry's subscribers must hear the end regardless.
 *
 * The log's size cap (`watchLogSize`) holds while the job's process group
 * exists, so a writer the command left behind is capped too; it ends with
 * the group, or at the session's end.
 *
 * The process handle is referenced on purpose: a `pi -p` parent's run stays
 * open while a job runs (`durable-turn.ts`), and the handle is what keeps the
 * Node process alive meanwhile. The time-limit timer and the size watcher are
 * unreferenced; a stop's polls are referenced, so an awaited stop completes
 * when nothing else keeps the loop alive.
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
	/** Times the log was cut at the size limit (`background-job-log.ts`). */
	logCuts: number;
	/** Set at the command's own exit when its group still held something; cleared once that is known gone. */
	leftovers?: Leftovers;
	/** Why the crash record could not be written or removed; the job runs regardless, and the next sweep retries. */
	recordError?: string;
}

/** The crash records of the jobs (`background-job-records.ts`), as the registry drives them. */
export interface JobRecordStore {
	/** Write the record of a job whose process is known; returns the record's path. */
	write: (job: BackgroundJob) => string;
	remove: (path: string) => void;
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
	/** The crash records; none when the caller keeps none (tests). */
	records?: JobRecordStore;
	/** Tests only: the log is cut past this many bytes instead of `LOG_SIZE_LIMIT_BYTES`. */
	logSizeLimitBytes?: number;
	/** Tests only: the process tools a stop and the exit scan use instead of the `ps`-backed ones. */
	processTools?: ProcessToolsLoader;
}

export interface JobEntry {
	job: BackgroundJob;
	/** Stop a running job with the end state its report names; a second call changes nothing. */
	stop: (state: "stopped" | "timed-out") => void;
	/** Settles with the end report. */
	ended: Promise<BackgroundJob>;
	/** The stop in progress, once one began: settles with whether the group was seen gone. */
	cleanup?: Promise<boolean>;
	/** The shell has exited: the command's own exit is frozen, whatever happens to its group. */
	shellExited: boolean;
	/** A stop arrived during the exit scan: once the scan has recorded the leftovers, they are stopped through their identity. */
	stopAfterScan: boolean;
	/** Ends the size watch of the log. */
	stopWatch: () => void;
	processTools: ProcessToolsLoader;
	/** Removes the crash record; a second call changes nothing. */
	forgetRecord: () => void;
}

interface JobRegistry {
	entries: Map<string, JobEntry>;
	listeners: Set<() => void>;
	/** Set while the process ends with its jobs (`closeJobAdmission`): no job starts. */
	admissionClosed?: true;
}

declare global {
	/** Versioned like `piSubagentsOutstandingWorkV1`. */
	var piSubagentsBackgroundJobsV1: JobRegistry | undefined;
}

const registry: JobRegistry = (globalThis.piSubagentsBackgroundJobsV1 ??= { entries: new Map(), listeners: new Set() });

/** Hex characters in a job id: short for the model, and distinct across the processes that share a session. */
const ID_BYTES = 2;

/** Draws before `startJob` gives up on a free log name. */
const ID_DRAWS = 8;

/** Pi's own choice on Unix (`utils/shell.js`): `/bin/bash`, else `bash` from PATH. Windows is not a target of this package. */
function shellPath(): string {
	return existsSync("/bin/bash") ? "/bin/bash" : "bash";
}

export function notify(): void {
	for (const listener of registry.listeners) listener();
}

/** A fresh id with an exclusively created log; the open descriptor is the caller's to close. */
export interface CreatedLog {
	id: string;
	logPath: string;
	fd: number;
}

export function createLog(logPathFor: (id: string) => string): CreatedLog {
	for (let draw = 0; draw < ID_DRAWS; draw++) {
		const id = `j-${randomBytes(ID_BYTES).toString("hex")}`;

		if (registry.entries.has(id)) continue;
		const logPath = logPathFor(id);

		mkdirSync(dirname(logPath), { recursive: true });
		const fd = openNewLog(logPath);

		if (fd !== undefined) return { id, logPath, fd };
	}

	throw new Error(`background job: no free log name after ${ID_DRAWS} draws in ${dirname(logPathFor("j-"))}`);
}

/**
 * The process ends with its jobs (a child's forced exit, `question-outcome.ts`): refuse every later start, so the
 * stop that follows misses no job. A start that already waits for this process's birth is refused too.
 */
export function closeJobAdmission(): void {
	registry.admissionClosed = true;
}

/** The end did not come after all (an operator took the session over): jobs start again. */
export function reopenJobAdmission(): void {
	delete registry.admissionClosed;
}

/** Start a job: the record is registered and `running` before this returns, and `onEnd` reports its end once. */
export function startJob(options: StartJobOptions): BackgroundJob {
	if (registry.admissionClosed) throw new Error("Not started: this session is ending and stops its background jobs.");
	const { id, logPath, fd } = createLog(options.logPathFor);

	const job: BackgroundJob = {
		id,
		command: options.command,
		cwd: options.cwd,
		logPath,
		startedAt: Date.now(),
		state: "running",
		logCuts: 0,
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
	let recordPath: string | undefined;

	const entry: JobEntry = {
		job,
		ended,
		stop: () => {},
		shellExited: false,
		stopAfterScan: false,
		stopWatch: () => {},
		processTools: options.processTools ?? loadProcessTools,
		forgetRecord: () => {
			if (recordPath === undefined) return;
			const path = recordPath;

			recordPath = undefined;

			try {
				options.records?.remove(path);
			} catch (error) {
				// The record stays on disk; the sweep at a later session start finds its processes gone and removes it.
				job.recordError = `the crash record ${path} could not be removed: ${error instanceof Error ? error.message : String(error)}`;
			}
		},
	};

	const end = (state: Exclude<JobState, "running">) => {
		if (job.state !== "running") return;

		if (timeout) clearTimeout(timeout);
		job.state = state;
		job.endedAt = Date.now();

		// The report before the notification: a hold that ends at a running count of zero finds it queued.
		try {
			options.onEnd(job);
		} catch (error) {
			console.error(
				`[pi-subagents] the end of background job ${id} could not be reported: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		notify();
		settle(job);

		// A stop removes the record once its group is seen gone (`cleanup`); live leftovers keep it; otherwise it goes now.
		if (chosenEnd === undefined && job.leftovers === undefined) entry.forgetRecord();
	};

	/** SIGTERM to the group now, SIGKILL on the stop's schedule; the record goes once the group is seen gone. */
	const startGroupStop = (pid: number, tools: ProcessToolsLoader) => {
		signalGroup(pid, "SIGTERM");
		// The shell may exit at once while a descendant that ignored SIGTERM stays in its group: escalate on the
		// group, not on the shell, and stay until the group is gone or the SIGKILL has had its confirmation.
		entry.cleanup = tools().then(({ inspector }) => stopGroup(pid, inspector));
		void entry.cleanup.then((gone) => (gone ? entry.forgetRecord() : undefined));
	};

	entry.stop = (state) => {
		if (job.state !== "running" || chosenEnd || child.pid === undefined) return;

		// The command has exited and its exit scan runs: its own exit stands, and what it left behind is stopped after
		// the scan, through the recorded members (`stopLeftovers`), never on the group's number alone.
		if (entry.shellExited) {
			entry.stopAfterScan = true;

			return;
		}

		chosenEnd = state;
		startGroupStop(child.pid, entry.processTools);
	};

	// A spawn failure (a missing shell or cwd): no exit event follows.
	child.on("error", (error) => {
		job.error = error.message;
		end("failed");
	});

	child.on("exit", (code, signal) => {
		job.exitCode = code;

		if (signal !== null) job.signal = signal;
		entry.shellExited = true;

		// The command is over: its time limit is not a limit on what it left behind.
		if (timeout) clearTimeout(timeout);

		if (chosenEnd !== undefined || child.pid === undefined) {
			end(chosenEnd ?? "exited");

			return;
		}

		const pid = child.pid;

		const endExited = (leftovers: Leftovers | undefined) => {
			if (leftovers !== undefined) job.leftovers = leftovers;
			end("exited");

			if (entry.stopAfterScan && leftovers?.kind === "processes") void stopLeftovers(id);
		};

		void entry
			.processTools()
			.then((tools) => scanLeftovers(pid, tools))
			.then((leftovers) => endExited(leftovers));
	});

	if (options.timeoutMs !== undefined) {
		timeout = setTimeout(() => entry.stop("timed-out"), options.timeoutMs);
		timeout.unref();
	}

	if (child.pid !== undefined) {
		const pid = child.pid;

		entry.stopWatch = watchLogSize(logPath, {
			limitBytes: options.logSizeLimitBytes ?? LOG_SIZE_LIMIT_BYTES,
			isWriterAlive: () => groupExists(pid),
			onCut: (cut) => {
				job.logCuts = cut;
			},
		});
	}

	registry.entries.set(id, entry);
	notify();

	// A spawn that failed has no process to find later: no record.
	if (options.records && child.pid !== undefined) {
		try {
			recordPath = options.records.write(job);
		} catch (error) {
			job.recordError = `the crash record could not be written: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	return job;
}

/** Admit a job this process runs through another tool (`adopted-jobs.ts`): status, stop and the session's end see it. */
export function admitJob(entry: JobEntry): void {
	if (registry.admissionClosed) throw new Error("Not started: this session is ending and stops its background jobs.");
	registry.entries.set(entry.job.id, entry);
	notify();
}

/** Stop a running job; returns its record, or undefined for an unknown id. An ended job is left as it is. */
export function stopJob(id: string): BackgroundJob | undefined {
	const entry = registry.entries.get(id);

	entry?.stop("stopped");

	return entry?.job;
}

/**
 * The job's leftovers as they are now. Undefined only when nothing runs in
 * the group any more (gone). Live members with a recorded one among them:
 * the group is still the job's, and the members now are its leftovers (a
 * leftover's own children included). Live members with none recorded: the
 * recorded ones have ended and the group may be the job's or another's, so
 * its leftovers are `unconfirmed` (kept, never signaled). `unreadable`: `ps`
 * could not answer, and what is recorded stands.
 */
async function currentLeftovers(
	job: BackgroundJob,
	tools: ProcessTools,
): Promise<Leftovers | undefined | "unreadable"> {
	// A snapshot: a stop's cleanup may clear the job's leftovers while the listing is read.
	const { leftovers, pid } = job;

	if (leftovers === undefined || pid === undefined) return undefined;

	if (!groupExists(pid)) return undefined;
	const rows = await tools.readRows();

	// Cleared meanwhile: a stop saw the group gone, and that verdict stands.
	if (job.leftovers === undefined) return undefined;

	if (rows === undefined) return "unreadable";
	const now = Date.now();
	const live = liveMembers(rows, pid, now);

	if (live.length === 0) return undefined;

	if (leftovers.kind === "processes" && holdsRecordedMember(rows, pid, leftovers.members, now)) {
		return { kind: "processes", members: live };
	}

	return { kind: "unconfirmed" };
}

/** The leftovers are known gone: nothing of the job runs, so its record goes too. */
function forgetLeftovers(entry: JobEntry): void {
	entry.job.leftovers = undefined;
	entry.forgetRecord();
}

/**
 * Look at the group of an exited job again and update its leftovers: the
 * members now (new descendants included) while a recorded one is still
 * there; unconfirmed once the recorded ones are gone while others run;
 * none once nothing runs there; unchanged when `ps` cannot tell. Returns
 * what the job now records.
 */
export async function refreshLeftovers(id: string): Promise<Leftovers | undefined> {
	const entry = registry.entries.get(id);

	if (!entry) return undefined;
	const current = await currentLeftovers(entry.job, await entry.processTools());

	if (current === undefined) forgetLeftovers(entry);
	else if (current !== "unreadable") entry.job.leftovers = current;

	return entry.job.leftovers;
}

/**
 * Stop what an exited job left running in its group: `signaled` (SIGTERM
 * now, SIGKILL on the stop's schedule; the leftovers and the record are
 * forgotten once the group is seen gone), `gone` (nothing runs in the
 * group any more), `unconfirmed` (the group still holds processes but none
 * of the recorded leftovers, or `ps` cannot tell what it holds: the group
 * id proves nothing, and nothing is signaled), `none` (the job has no
 * leftovers).
 */
export async function stopLeftovers(id: string): Promise<"signaled" | "gone" | "unconfirmed" | "none"> {
	const entry = registry.entries.get(id);

	if (!entry || entry.job.leftovers === undefined || entry.job.pid === undefined) return "none";
	const { job } = entry;
	const pid = entry.job.pid;
	const tools = await entry.processTools();
	const current = await currentLeftovers(job, tools);

	if (current === "unreadable") return "unconfirmed";

	if (current === undefined) {
		forgetLeftovers(entry);

		return "gone";
	}

	job.leftovers = current;

	if (current.kind === "unconfirmed") return "unconfirmed";

	signalGroup(pid, "SIGTERM");
	const cleanup = stopGroup(pid, tools.inspector);

	entry.cleanup = cleanup;
	void cleanup.then((gone) => (gone ? forgetLeftovers(entry) : undefined));

	return "signaled";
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
 * A job whose command has exited while its exit scan runs is left as it is:
 * what it left behind is its own, the scan is not awaited, and its late
 * report reaches nobody (`stoppedBySessionEnd`). The record of a job with
 * live leftovers stays: the next session start reports them. Returns the jobs whose
 * group was not seen stopped: SIGKILL was sent and the confirmation passed
 * with a member that may still run. Awaited from the extension's real-exit
 * shutdown path, never on a `/reload`.
 */
export async function stopAllJobs(): Promise<BackgroundJob[]> {
	const entries = [...registry.entries.values()];

	for (const entry of entries) {
		entry.job.stoppedBySessionEnd = true;
		entry.stopWatch();

		if (entry.job.state === "running" && !entry.shellExited) entry.stop("stopped");
	}

	const gone = await Promise.all(entries.map((entry) => entry.cleanup ?? Promise.resolve(true)));

	registry.entries.clear();

	return entries.flatMap((entry, index) => (gone[index] ? [] : [entry.job]));
}
