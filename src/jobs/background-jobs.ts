import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import {
	currentLeftovers,
	type Leftovers,
	type ProcessTools,
	type ProcessToolsLoader,
	signalGroup,
	stopGroup,
} from "./background-job-group.ts";
import { openNewLog } from "./log/background-job-log.ts";
import { removeStaleExitKill } from "./stale-exit-kill-handler.ts";
import { holderPathFor, type JobLogHolder, publishHolder, releaseHolder } from "./log/job-log-holders.ts";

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

export type TimeLimitArmer = (onLimit: () => void, ms: number) => { clear: () => void };

export const armTimeLimit: TimeLimitArmer = (onLimit, ms) => {
	const timer = setTimeout(onLimit, ms);

	timer.unref();

	return { clear: () => clearTimeout(timer) };
};

export type OperatorCleanup = { outcome: Awaited<ReturnType<typeof stopLeftovers>>; pids: number[] };

// WARNING: the fields stay flat and the last five optional: a job started by another build stays in the V1 slot across /reload. An entry from a build before the job guard has no `guardHoldsGroup`, one from before the operator's stop has no `honorsOperatorStop`, and one from before the agent's quiet stop no `honorsAgentStop`: its end reporter cannot honor them.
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
	guardHoldsGroup?: () => boolean;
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

	const end = (state: Exclude<JobState, "running">, endedAt = Date.now()) => {
		if (job.state !== "running") return;
		job.state = state;
		job.endedAt = endedAt;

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

export function requireOpenAdmission() {
	if (registry.admissionClosed) throw new Error("Not started: this session is ending and stops its background jobs.");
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
	const current = await currentLeftovers(pid, entry.job, tools, () => entry.guardHoldsGroup?.() === true);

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

// WARNING: the caller has proven the group to be the job's.
function endGroup(entry: JobEntry, pid: number, tools: Promise<ProcessTools>) {
	signalGroup(pid, "SIGTERM");
	entry.cleanup = tools.then(({ inspector }) => stopGroup(pid, inspector));
	void entry.cleanup.then((gone) => (gone ? forgetLeftovers(entry) : undefined));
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

	endGroup(entry, pid, Promise.resolve(tools));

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

async function stopAtSessionEnd(entry: JobEntry) {
	const { job, processTools } = entry;

	job.stoppedBySessionEnd = true;
	entry.stopWatch?.();

	if (job.state === "running" && !entry.shellExited) entry.stop("stopped");
	else if (entry.cleanup === undefined && job.pid !== undefined && processTools !== undefined) {
		// WARNING: the guard proves the group, so neither a scan in progress nor a `ps` that fails leaves the command's processes behind.
		if (entry.guardHoldsGroup?.()) endGroup(entry, job.pid, processTools());
		else if (job.leftovers !== undefined && (await stopLeftovers(job.id)) === "unconfirmed") return false;
	}

	return (await entry.cleanup) ?? true;
}

// WARNING: what a command left in its group ends with the session too; only a job whose guard was killed, or that an earlier build started, still needs the proof of its recorded leftovers.
export async function stopAllJobs() {
	const entries = [...registry.entries.values()];
	const gone = await Promise.all(entries.map(stopAtSessionEnd));

	registry.entries.clear();

	return entries.flatMap((entry, index) => (gone[index] ? [] : [entry.job]));
}
