import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, existsSync } from "node:fs";
import { dirname } from "node:path";
import {
	currentLeftovers,
	groupExists,
	type Leftovers,
	loadProcessTools,
	type ProcessTools,
	type ProcessToolsLoader,
	scanLeftovers,
	signalGroup,
	stopGroup,
} from "./background-job-group.ts";
import { LOG_SIZE_LIMIT_BYTES, openNewLog, watchLogSize } from "./log/background-job-log.ts";
import { removeStaleExitKill } from "./stale-exit-kill-handler.ts";
import {
	holderPathFor,
	type JobLogHolder,
	ownBirth,
	publishHolder,
	releaseHolder,
	replaceHolder,
} from "./log/job-log-holders.ts";

export type JobState = "running" | "exited" | "stopped" | "timed-out" | "failed";

export interface OperatorStop {
	by: "operator";
	note?: string;
	wake: boolean;
}

export interface AgentStop {
	by: "agent";
}

export type StopBy = OperatorStop | AgentStop;

// WARNING: "stopping" until the group stop's verdict; only "seen-stopped" lets the exit message go without a turn.
export type AgentStopState = "stopping" | "seen-stopped" | "not-seen-stopped";

export interface BackgroundJob {
	id: string;
	title?: string;
	command: string;
	cwd: string;
	logPath: string;
	pid?: number;
	startedAt: number;
	endedAt?: number;
	timeLimitMs?: number;
	state: JobState;
	exitCode?: number | null;
	signal?: NodeJS.Signals;
	error?: string;
	stoppedBySessionEnd?: true;
	stopRequested?: "stopped" | "timed-out";
	operatorStop?: OperatorStop;
	agentStop?: AgentStopState;
	logCuts: number;
	outputAt?: number;
	outputRevision?: number;
	leftovers?: Leftovers;
	recordError?: string;
	failedWhileRunning?: true;
	fullOutputPath?: string;
	logError?: string;
}

export interface JobRecordStore {
	write: (job: BackgroundJob) => string;
	remove: (path: string) => void;
}

export interface JobShell {
	shell: string;
	args: readonly string[];
	command: string;
	env: NodeJS.ProcessEnv;
}

export interface StartJobOptions {
	title?: string;
	command: string;
	shell?: JobShell;
	cwd: string;
	logPathFor: (id: string) => string;
	timeoutMs?: number;
	onEnd: (job: BackgroundJob) => void;
	onOperatorCleanup?: (job: BackgroundJob, cleanup: OperatorCleanup) => void;
	records?: JobRecordStore;
	recordsDir?: string;
	logSizeLimitBytes?: number;
	processTools?: ProcessToolsLoader;
	armTimeLimit?: TimeLimitArmer;
}

export type TimeLimitArmer = (onLimit: () => void, ms: number) => { clear: () => void };

function armTimeLimit(onLimit: () => void, ms: number) {
	const timer = setTimeout(onLimit, ms);

	timer.unref();

	return { clear: () => clearTimeout(timer) };
}

export type OperatorCleanup = { outcome: Awaited<ReturnType<typeof stopLeftovers>>; pids: number[] };

// WARNING: the fields stay flat and the last four optional: a job started by another build stays in the V1 slot across /reload. An entry from a build before the operator's stop has no `honorsOperatorStop`, and one from before the agent's quiet stop no `honorsAgentStop`: its end reporter cannot honor them.
export interface JobEntry {
	job: BackgroundJob;
	stop: (state: "stopped" | "timed-out", by?: StopBy) => void;
	honorsOperatorStop?: true;
	honorsAgentStop?: true;
	ended: Promise<BackgroundJob>;
	cleanup?: Promise<boolean>;
	shellExited?: boolean;
	stopWatch?: () => void;
	processTools?: ProcessToolsLoader;
	forgetRecord?: () => void;
}

interface JobRegistry {
	entries: Map<string, JobEntry>;
	listeners: Set<() => void>;
	admissionClosed?: true;
}

declare global {
	var piSubagentsBackgroundJobsV1: JobRegistry | undefined;
	var piSubagentsJobOutputListenersV1: Set<() => void> | undefined;
}

const registry: JobRegistry = (globalThis.piSubagentsBackgroundJobsV1 ??= { entries: new Map(), listeners: new Set() });

removeStaleExitKill(registry.entries.values());

const outputListeners = (globalThis.piSubagentsJobOutputListenersV1 ??= new Set());

const ID_BYTES = 2;

const ID_DRAWS = 8;

function defaultShell(command: string) {
	return {
		shell: existsSync("/bin/bash") ? "/bin/bash" : "bash",
		args: ["-c"],
		command,
		env: process.env,
	} satisfies JobShell;
}

// WARNING: a listener runs after the transition it observes is complete; its failure is its own and never stops the next listener or the caller.
function callEach(listeners: Set<() => void>, what: string) {
	for (const listener of listeners) {
		try {
			listener();
		} catch (error) {
			console.error(
				`[pi-subagents] a ${what} listener failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
}

export function notify() {
	callEach(registry.listeners, "background job");
}

export function noteJobOutput(job: BackgroundJob) {
	job.outputAt = Date.now();
	job.outputRevision = (job.outputRevision ?? 0) + 1;

	callEach(outputListeners, "background job output");
}

export function subscribeJobOutput(listener: () => void) {
	outputListeners.add(listener);

	return () => {
		outputListeners.delete(listener);
	};
}

interface CreatedLog {
	id: string;
	logPath: string;
	fd: number;
}

// WARNING: the holder comes first, in a folder that must exist: no log without a holder, no job in a claimed folder.
export function createLog(logPathFor: (id: string) => string, holder: JobLogHolder) {
	for (let draw = 0; draw < ID_DRAWS; draw++) {
		const id = `j-${randomBytes(ID_BYTES).toString("hex")}`;

		if (registry.entries.has(id)) continue;
		const logPath = logPathFor(id);

		if (!publishHolder(holderPathFor(logPath), holder)) continue;
		let fd: number | undefined;

		try {
			fd = openNewLog(logPath);
		} finally {
			if (fd === undefined) releaseHolder(holderPathFor(logPath));
		}

		if (fd !== undefined) return { id, logPath, fd } satisfies CreatedLog;
	}

	throw new Error(`background job: no free log name after ${ID_DRAWS} draws in ${dirname(logPathFor("j-"))}`);
}

export function releaseJobLog(job: BackgroundJob) {
	try {
		releaseHolder(holderPathFor(job.logPath));
	} catch (error) {
		job.recordError = `the log's holder could not be removed, so its log is kept until removed by hand: ${error instanceof Error ? error.message : String(error)}`;
	}
}

export interface OpenJobOptions {
	title?: string;
	command: string;
	cwd: string;
	logPathFor: (id: string) => string;
	holder: JobLogHolder;
	startedAt?: number;
	timeLimitMs?: number;
	startStop: (entry: JobEntry) => void;
	onEnd: (job: BackgroundJob) => void;
}

export function openJob(options: OpenJobOptions) {
	const { id, logPath, fd } = createLog(options.logPathFor, options.holder);

	const job: BackgroundJob = {
		id,
		command: options.command,
		cwd: options.cwd,
		logPath,
		startedAt: options.startedAt ?? Date.now(),
		state: "running",
		logCuts: 0,
	};

	if (options.title !== undefined) job.title = options.title;

	if (options.timeLimitMs !== undefined) job.timeLimitMs = options.timeLimitMs;

	let settle!: (job: BackgroundJob) => void;

	const entry: JobEntry = {
		job,
		ended: new Promise<BackgroundJob>((resolve) => {
			settle = resolve;
		}),
		// WARNING: the stop that wins sets the reason and the operator's choice in this one transition; a later stop changes nothing.
		stop: (state, by) => {
			if (job.state !== "running" || job.stopRequested !== undefined) return;
			job.stopRequested = state;

			if (by?.by === "operator") job.operatorStop = by;

			if (!entry.shellExited) {
				if (by?.by === "agent") job.agentStop = "stopping";
				options.startStop(entry);
			}

			notify();
		},
		honorsOperatorStop: true,
		honorsAgentStop: true,
	};

	const end = (state: Exclude<JobState, "running">) => {
		if (job.state !== "running") return;
		job.state = state;
		job.endedAt = Date.now();

		try {
			options.onEnd(job);
		} catch (error) {
			console.error(
				`[pi-subagents] the end of background job ${id} could not be reported: ${error instanceof Error ? error.message : String(error)}`,
			);
		}

		notify();
		settle(job);
	};

	return { job, fd, entry, end };
}

export function closeJobAdmission() {
	registry.admissionClosed = true;
}

export function reopenJobAdmission() {
	delete registry.admissionClosed;
}

function requireOpenAdmission() {
	if (registry.admissionClosed) throw new Error("Not started: this session is ending and stops its background jobs.");
}

export function startJob(options: StartJobOptions) {
	requireOpenAdmission();
	const holder: JobLogHolder = { version: 1, starter: ownBirth() };

	if (options.recordsDir !== undefined) holder.recordsDir = options.recordsDir;

	const { job, fd, entry, end } = openJob({
		title: options.title,
		command: options.command,
		cwd: options.cwd,
		logPathFor: options.logPathFor,
		holder: { ...holder, groupPending: true },
		timeLimitMs: options.timeoutMs,
		startStop: (stopping) => {
			const group = stopping.job.pid;

			if (group === undefined) return;
			signalGroup(group, "SIGTERM");
			stopping.cleanup = stopStartedGroup(group);
		},
		onEnd: options.onEnd,
	});

	const { id, logPath } = job;
	const processTools = options.processTools ?? loadProcessTools;
	let timeout: { clear: () => void } | undefined;
	let recordPath: string | undefined;
	let child: ChildProcess;
	const run = options.shell ?? defaultShell(options.command);

	try {
		// WARNING: keep this process handle referenced: it keeps a `pi -p` parent alive while the job runs (`durable-turn.ts`).
		child = spawn(run.shell, [...run.args, run.command], {
			cwd: options.cwd,
			detached: true,
			stdio: ["ignore", fd, fd],
			env: run.env,
		});
	} catch (error) {
		releaseHolder(holderPathFor(logPath));

		throw error;
	} finally {
		closeSync(fd);
	}

	const { pid } = child;

	job.pid = pid;

	const forgetRecord = () => {
		releaseJobLog(job);

		if (recordPath === undefined) return;
		const path = recordPath;

		recordPath = undefined;

		try {
			options.records?.remove(path);
		} catch (error) {
			job.recordError = `the crash record ${path} could not be removed: ${error instanceof Error ? error.message : String(error)}`;
		}
	};

	async function stopStartedGroup(group: number) {
		const gone = await stopGroup(group, (await processTools()).inspector);

		if (gone) forgetRecord();

		return gone;
	}

	const endStopped = async (state: "stopped" | "timed-out") => {
		if (job.agentStop === "stopping" && entry.cleanup !== undefined) {
			const gone = await entry.cleanup.catch(() => false);

			job.agentStop = gone ? "seen-stopped" : "not-seen-stopped";
		}

		end(state);
	};

	const endExited = async (group: number) => {
		const leftovers = await scanLeftovers(group, await processTools());

		if (leftovers !== undefined) job.leftovers = leftovers;
		end("exited");

		if (leftovers === undefined) forgetRecord();

		// WARNING: a stop during the scan signaled nothing: only the scan proves whose the group is.
		if (job.stopRequested === undefined || leftovers?.kind !== "processes") return;
		const pids = leftovers.members.map((member) => member.pid);

		// WARNING: this report runs detached from the stop that asked for it: it reports its own failure, as onEnd does.
		try {
			const outcome = await stopLeftovers(id);

			if (job.operatorStop !== undefined) options.onOperatorCleanup?.(job, { outcome, pids });
		} catch (error) {
			console.error(
				`[pi-subagents] the operator's cleanup of background job ${id} could not be reported: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	child.on("error", (error) => {
		job.error = error.message;
		timeout?.clear();
		end("failed");
		forgetRecord();
	});

	if (pid !== undefined) {
		try {
			replaceHolder(holderPathFor(logPath), { ...holder, group: { pid, startedAt: job.startedAt } });
		} catch (error) {
			job.recordError = `the log's holder could not name the job, so its log is kept until removed by hand: ${error instanceof Error ? error.message : String(error)}`;
		}

		child.on("exit", (code, signal) => {
			job.exitCode = code;

			if (signal !== null) job.signal = signal;
			entry.shellExited = true;
			timeout?.clear();
			void (job.stopRequested === undefined ? endExited(pid) : endStopped(job.stopRequested));
		});

		entry.stopWatch = watchLogSize(logPath, {
			limitBytes: options.logSizeLimitBytes ?? LOG_SIZE_LIMIT_BYTES,
			isWriterAlive: () => groupExists(pid),
			onCut: (cut) => {
				job.logCuts = cut;
			},
			onGrow: () => noteJobOutput(job),
		});
	}

	entry.shellExited = false;
	entry.processTools = processTools;
	entry.forgetRecord = forgetRecord;

	if (options.timeoutMs !== undefined) {
		timeout = (options.armTimeLimit ?? armTimeLimit)(() => entry.stop("timed-out"), options.timeoutMs);
	}

	registry.entries.set(id, entry);
	notify();

	if (options.records && pid !== undefined) {
		try {
			recordPath = options.records.write(job);
		} catch (error) {
			job.recordError = `the crash record could not be written: ${error instanceof Error ? error.message : String(error)}`;
		}
	}

	return job;
}

// WARNING: transfer runs after the registration and before any listener: ownership moves before anyone can observe or act on the job.
export function admitJob(entry: JobEntry, transfer?: () => void) {
	requireOpenAdmission();
	registry.entries.set(entry.job.id, entry);

	try {
		transfer?.();
	} catch (error) {
		registry.entries.delete(entry.job.id);

		throw error;
	}

	notify();
}

export function stopJob(id: string, by?: StopBy) {
	const entry = registry.entries.get(id);
	const honored = by?.by === "agent" ? entry?.honorsAgentStop : entry?.honorsOperatorStop;

	if (honored === true) entry?.stop("stopped", by);
	else entry?.stop("stopped");

	return entry?.job;
}

export function honorsOperatorStop(id: string) {
	return registry.entries.get(id)?.honorsOperatorStop === true;
}

function forgetLeftovers(entry: JobEntry) {
	entry.job.leftovers = undefined;
	entry.forgetRecord?.();
}

async function recheckLeftovers(entry: JobEntry, pid: number, tools: ProcessTools) {
	const current = await currentLeftovers(pid, entry.job, tools);

	if (current === "unreadable") return "unconfirmed";

	if (current === undefined) {
		forgetLeftovers(entry);

		return "gone";
	}

	entry.job.leftovers = current;

	return current.kind;
}

export async function refreshLeftovers(id: string) {
	const entry = registry.entries.get(id);

	if (entry?.processTools === undefined || entry.job.pid === undefined) return undefined;
	await recheckLeftovers(entry, entry.job.pid, await entry.processTools());

	return entry.job.leftovers;
}

export async function stopLeftovers(id: string) {
	const entry = registry.entries.get(id);

	if (entry?.processTools === undefined || entry.job.leftovers === undefined || entry.job.pid === undefined) {
		return "none";
	}

	const { pid } = entry.job;
	const tools = await entry.processTools();
	const found = await recheckLeftovers(entry, pid, tools);

	if (found !== "processes") return found;

	signalGroup(pid, "SIGTERM");
	entry.cleanup = stopGroup(pid, tools.inspector);
	void entry.cleanup.then((gone) => (gone ? forgetLeftovers(entry) : undefined));

	return "signaled";
}

export function findJob(id: string) {
	return registry.entries.get(id)?.job;
}

export function listJobs() {
	return [...registry.entries.values()].map((entry) => entry.job);
}

// WARNING: a job whose shell exited or whose stop was asked is still "running" until its end is reported; its exit message is due, so it is left out.
export function runningJobsNotEnding() {
	return [...registry.entries.values()].flatMap((entry) =>
		entry.job.state === "running" && !entry.shellExited && entry.job.stopRequested === undefined ? [entry.job] : [],
	);
}

export function runningJobCount() {
	let count = 0;

	for (const { job } of registry.entries.values()) if (job.state === "running") count++;

	return count;
}

export function subscribeJobs(listener: () => void) {
	registry.listeners.add(listener);

	return () => {
		registry.listeners.delete(listener);
	};
}

export async function stopAllJobs() {
	const entries = [...registry.entries.values()];

	for (const entry of entries) {
		entry.job.stoppedBySessionEnd = true;
		entry.stopWatch?.();

		if (entry.job.state === "running" && !entry.shellExited) entry.stop("stopped");
	}

	const gone = await Promise.all(entries.map((entry) => entry.cleanup ?? Promise.resolve(true)));

	registry.entries.clear();

	return entries.flatMap((entry, index) => (gone[index] ? [] : [entry.job]));
}
