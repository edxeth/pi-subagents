import { lstatSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import { PROJECTS_CACHE_FOLDER } from "../../cache-paths.ts";
import { liveMembers } from "../background-job-group.ts";
import { listJobs } from "../background-jobs.ts";
import { entriesIfPresent, hasFsCode } from "./fs-errors.ts";
import {
	checkPrivateFolder,
	claimedFolderName,
	currentSessionJobLogFolder,
	forgetSessionJobLogFolder,
	JOB_LOGS_MAX_BYTES,
	jobLogTempRoot,
	readRootFolderName,
	type RootFolderName,
} from "./job-log-folders.ts";
import {
	type Birth,
	CREATOR_HOLDER,
	type HolderRead,
	type HolderReads,
	holderPathFor,
	type JobLogHolder,
	readHolders,
	sameHolders,
} from "./job-log-holders.ts";
import { type OpenFiles, type OpenFilesReader, openFileReason, readOpenFiles } from "./job-log-open-files.ts";
import {
	PS_IDENTITY_ARGS,
	type ProcessRow,
	type ProcessTableReader,
	readProcessRows,
	readProcessTableWithPs,
	startedNear,
} from "../../process/process-table.ts";

export const JOB_LOG_PRUNE_GRACE_MS = 60 * 1000;

const LOG_FILE = /\.log$/;

const ZOMBIE_STAT_PREFIX = "Z";

interface ProcessView {
	rows: ProcessRow[] | undefined;
	now: number;
	ownPid: number;
}

type Liveness = "alive" | "gone" | "unproven";

function processState(birth: Birth, view: ProcessView) {
	if (view.rows === undefined) return "unproven" satisfies Liveness;
	const row = view.rows.find((candidate) => candidate.pid === birth.pid);

	if (row === undefined || row.stat.startsWith(ZOMBIE_STAT_PREFIX)) return "gone" satisfies Liveness;

	return (startedNear(row, birth.startedAt, view.now) ? "alive" : "unproven") satisfies Liveness;
}

function groupGone(group: Birth, view: ProcessView) {
	return view.rows !== undefined && liveMembers(view.rows, group.pid, view.now).length === 0;
}

function writerKeepReason(name: string, holder: JobLogHolder, view: ProcessView) {
	const starter = processState(holder.starter, view);

	if (starter === "alive") return `the process ${holder.starter.pid} of the holder ${name} still runs`;

	if (starter === "unproven") {
		return `the process ${holder.starter.pid} of the holder ${name} cannot be proven gone (ps could not be read, or that pid has another start time)`;
	}

	if (holder.groupPending) {
		return `the job of the holder ${name} may have started before its process ${holder.starter.pid} ended, and its process group is not named`;
	}

	if (holder.group !== undefined && !groupGone(holder.group, view)) {
		return `the process group ${holder.group.pid} of the holder ${name} still holds processes`;
	}

	return undefined;
}

function holderKeepReason(name: string, read: HolderRead, view: ProcessView) {
	if (read.kind === "unreadable") return `the holder ${name} cannot be read, so its writer is not proven gone`;
	const { holder } = read;

	if (holder.starter.pid !== view.ownPid) return writerKeepReason(name, holder, view);

	// WARNING: this process removes only folders it no longer uses, so its own creator holder never keeps one.
	if (name === CREATOR_HOLDER) return undefined;

	return `the job of the holder ${name} was started by this process and is not proven ended`;
}

// WARNING: a holder in the shared temp folder names its records folder; only <cache folder>/projects/<project>/background-jobs counts, in any cache folder.
function isCacheRecordsDir(dir: string) {
	return (
		isAbsolute(dir) && basename(dir) === "background-jobs" && basename(dirname(dirname(dir))) === PROJECTS_CACHE_FOLDER
	);
}

function recordsDirsOf(holders: HolderReads) {
	return [...holders.values()].flatMap((read) => {
		const dir = read.kind === "holder" ? read.holder.recordsDir : undefined;

		return dir !== undefined && isCacheRecordsDir(dir) ? [dir] : [];
	});
}

export interface PruneJobLogsOptions {
	maxBytes?: number;
	keep: ReadonlySet<string>;
	readOpenFiles?: OpenFilesReader;
}

interface JobLogFile {
	path: string;
	size: number;
	mtimeMs: number;
	dev: number;
	ino: number;
	birthtimeMs: number;
}

function subfolders(dir: string) {
	return entriesIfPresent(dir)
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(dir, entry.name));
}

function logsIn(folder: string) {
	return entriesIfPresent(folder).flatMap((entry) => {
		if (!entry.isFile() || !LOG_FILE.test(entry.name)) return [];
		const path = join(folder, entry.name);
		const stats = lstatSync(path, { throwIfNoEntry: false });

		if (stats?.isFile() !== true) return [];
		const { size, mtimeMs, dev, ino, birthtimeMs } = stats;

		return [{ path, size, mtimeMs, dev, ino, birthtimeMs }];
	}) satisfies JobLogFile[];
}

// WARNING: a writer that left the job's process group (`setsid`) is in no holder: only the open files show it.
function openReasonIn(folder: string, files: OpenFiles) {
	for (const log of logsIn(folder).concat(subfolders(folder).flatMap(logsIn))) {
		const reason = openFileReason(files, log.path, log);

		if (reason !== undefined) return reason;
	}

	return undefined;
}

function rootExists(root: string) {
	if (lstatSync(root, { throwIfNoEntry: false }) === undefined) return false;
	checkPrivateFolder(root, "the job log root");

	return true;
}

function held(log: JobLogFile) {
	return lstatSync(holderPathFor(log.path), { throwIfNoEntry: false }) !== undefined;
}

function sameFile(log: JobLogFile) {
	const now = lstatSync(log.path, { throwIfNoEntry: false });

	return now?.isFile() === true && now.dev === log.dev && now.ino === log.ino;
}

// WARNING: a held or open log is never pruned; names are never reused (`jobLogFileName`), and holder, open files and identity are checked right before the unlink.
export function pruneJobLogs(root: string, now: number, options: PruneJobLogsOptions) {
	const maxBytes = options.maxBytes ?? JOB_LOGS_MAX_BYTES;
	const removed: string[] = [];

	if (!rootExists(root)) return removed;
	let files: OpenFiles | undefined;

	const protectedLog = (log: JobLogFile) => {
		if (options.keep.has(log.path) || now - log.mtimeMs <= JOB_LOG_PRUNE_GRACE_MS || held(log)) return true;
		files ??= (options.readOpenFiles ?? readOpenFiles)(root);

		return openFileReason(files, log.path, log) !== undefined || held(log) || !sameFile(log);
	};

	const logs = subfolders(root)
		.flatMap((session) => logsIn(session).concat(subfolders(session).flatMap(logsIn)))
		.toSorted((a, b) => a.mtimeMs - b.mtimeMs);

	let total = logs.reduce((sum, log) => sum + log.size, 0);

	for (const log of logs) {
		if (total <= maxBytes) break;

		if (protectedLog(log)) continue;
		rmSync(log.path, { force: true });
		removed.push(log.path);
		total -= log.size;
	}

	return removed;
}

export function pruneAllJobLogs(keepAlso: readonly string[] = []) {
	const root = jobLogTempRoot();

	if (!rootExists(root)) return [];

	const keep = new Set(
		listJobs().flatMap((job) => (job.state === "running" || job.leftovers !== undefined ? [job.logPath] : [])),
	);

	for (const path of keepAlso) keep.add(path);

	return pruneJobLogs(root, Date.now(), { keep });
}

async function readRows(readProcessTable: ProcessTableReader) {
	try {
		return readProcessRows(await readProcessTable(PS_IDENTITY_ARGS));
	} catch (error) {
		if (error instanceof Error) return undefined;

		throw error;
	}
}

function keepReasonOf(holders: HolderReads, view: ProcessView) {
	for (const [name, read] of holders) {
		const reason = holderKeepReason(name, read, view);

		if (reason !== undefined) return reason;
	}

	return undefined;
}

// WARNING: a claimed folder goes back only to a free name (rename never replaces a folder with content).
function putBack(claimed: string, folder: string, why: string) {
	try {
		renameSync(claimed, folder);
	} catch (error) {
		if (!(error instanceof Error)) throw error;

		return `${why}, and it could not be put back (${error.message}): it stays as ${claimed}`;
	}

	return why;
}

// WARNING: claim by rename, then compare the holders: a holder published before the claim shows, and none can be after it.
function claimAndRemove(folder: string, before: HolderReads, claimer: number) {
	const claimed = join(dirname(folder), claimedFolderName(folder, claimer));

	try {
		renameSync(folder, claimed);
	} catch (error) {
		if (hasFsCode(error, "ENOENT")) return undefined;

		throw error;
	}

	let after: HolderReads;

	try {
		after = readHolders(claimed);
	} catch (error) {
		if (!(error instanceof Error)) throw error;

		return putBack(claimed, folder, `its holders could not be read again after its claim (${error.message})`);
	}

	if (sameHolders(before, after)) {
		rmSync(claimed, { recursive: true, force: true });

		return undefined;
	}

	return putBack(claimed, folder, "a job started in it while it was removed");
}

export interface JobLogFolderOptions {
	ownPid?: number;
	readProcessTable?: ProcessTableReader;
	readOpenFiles?: OpenFilesReader;
}

type SessionEndRemoval =
	| { kind: "none" }
	| { kind: "removed"; folder: string }
	| { kind: "kept"; folder: string; reason: string };

function needsProcessTable(holders: HolderReads, ownPid: number) {
	return [...holders].some(
		([name, read]) => name !== CREATOR_HOLDER || read.kind !== "holder" || read.holder.starter.pid !== ownPid,
	);
}

export async function removeSessionJobLogFolder(options: JobLogFolderOptions = {}) {
	const folder = forgetSessionJobLogFolder();

	if (folder === undefined) return { kind: "none" } satisfies SessionEndRemoval;

	return removeEndedSessionFolder(folder, options);
}

export async function removeEndedSessionFolder(folder: string, options: JobLogFolderOptions = {}) {
	const ownPid = options.ownPid ?? process.pid;
	// WARNING: holders before the process table, so every process they name existed when ps ran.
	const before = readHolders(folder);

	const rows = needsProcessTable(before, ownPid)
		? await readRows(options.readProcessTable ?? readProcessTableWithPs)
		: [];

	const reason =
		keepReasonOf(before, { rows, now: Date.now(), ownPid }) ??
		openReasonIn(folder, (options.readOpenFiles ?? readOpenFiles)(folder)) ??
		claimAndRemove(folder, before, ownPid);

	if (reason !== undefined) return { kind: "kept", folder, reason } satisfies SessionEndRemoval;

	return { kind: "removed", folder } satisfies SessionEndRemoval;
}

export async function removeSessionJobLogsAtEnd(warn: (message: string) => void, options: JobLogFolderOptions = {}) {
	try {
		await removeSessionJobLogFolder(options);
	} catch (error) {
		warn(
			`[pi-subagents] the session's job log folder could not be removed at its end: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

type Claim = Extract<RootFolderName, { kind: "deleting" }>;

type SweepCandidate = { folder: string } & (
	| Extract<RootFolderName, { kind: "creating" }>
	| (Claim & { holders: HolderReads })
	| { kind: "session"; holders: HolderReads }
);

function sweepCandidate(folder: string) {
	const name = readRootFolderName(basename(folder));

	if (name.kind === "creating") return { ...name, folder } satisfies SweepCandidate;

	return { ...name, folder, holders: readHolders(folder) } satisfies SweepCandidate;
}

function listedAlive(pid: number, view: ProcessView) {
	return view.rows?.some((row) => row.pid === pid && !row.stat.startsWith(ZOMBIE_STAT_PREFIX)) !== false;
}

type SweepOutcome = { kind: "removed" } | { kind: "left" } | { kind: "kept"; reason: string };

// WARNING: a claim of a gone claimer (or of this process, whose claims span no await) was cut short: removed when nothing holds it, else put back under its name.
function sweepClaimed(
	{ folder, holders, claimer, original }: Extract<SweepCandidate, { kind: "deleting" }>,
	view: ProcessView,
	files: () => OpenFiles,
) {
	if (claimer !== undefined && claimer !== view.ownPid && listedAlive(claimer, view)) {
		return { kind: "left" } satisfies SweepOutcome;
	}

	const why = keepReasonOf(holders, view) ?? openReasonIn(folder, files());

	if (why === undefined) {
		rmSync(folder, { recursive: true, force: true });

		return { kind: "removed" } satisfies SweepOutcome;
	}

	if (original === undefined) {
		return { kind: "kept", reason: `${why}, and its name does not tell where it came from` } satisfies SweepOutcome;
	}

	const restored = join(dirname(folder), original);
	const reason = putBack(folder, restored, why);

	return { kind: "kept", reason: reason === why ? `${why}: it is back as ${restored}` : reason } satisfies SweepOutcome;
}

function sweepOne(candidate: SweepCandidate, view: ProcessView, files: () => OpenFiles) {
	if (candidate.kind === "creating") {
		const { pid } = candidate;

		if (pid === undefined || pid === view.ownPid || listedAlive(pid, view))
			return { kind: "left" } satisfies SweepOutcome;
		rmSync(candidate.folder, { recursive: true, force: true });

		return { kind: "removed" } satisfies SweepOutcome;
	}

	if (candidate.kind === "deleting") return sweepClaimed(candidate, view, files);

	if (!candidate.holders.has(CREATOR_HOLDER)) return { kind: "left" } satisfies SweepOutcome;

	if (keepReasonOf(candidate.holders, view) !== undefined) return { kind: "left" } satisfies SweepOutcome;

	if (openReasonIn(candidate.folder, files()) !== undefined) return { kind: "left" } satisfies SweepOutcome;

	const reason = claimAndRemove(candidate.folder, candidate.holders, view.ownPid);

	return reason === undefined
		? ({ kind: "removed" } satisfies SweepOutcome)
		: ({ kind: "kept", reason } satisfies SweepOutcome);
}

function sweepCandidates(root: string) {
	const liveFolder = currentSessionJobLogFolder();

	return subfolders(root).flatMap((folder) => (folder === liveFolder ? [] : [sweepCandidate(folder)]));
}

export function recordsDirsUnderRoot() {
	const root = jobLogTempRoot();

	if (!rootExists(root)) return [];

	return [...new Set(subfolders(root).flatMap((folder) => recordsDirsOf(readHolders(folder))))];
}

export interface SweepJobLogFoldersOptions extends JobLogFolderOptions {
	onKept?: (folder: string, reason: string) => void;
}

export async function sweepJobLogFolders(options: SweepJobLogFoldersOptions = {}) {
	const root = jobLogTempRoot();
	const removed: string[] = [];

	if (!rootExists(root)) return removed;
	// WARNING: holders before the process table, so every process they name existed when ps ran.
	const candidates = sweepCandidates(root);

	if (candidates.length === 0) return removed;
	const rows = await readRows(options.readProcessTable ?? readProcessTableWithPs);

	if (rows === undefined) return removed;
	const view: ProcessView = { rows, now: Date.now(), ownPid: options.ownPid ?? process.pid };

	let files: OpenFiles | undefined;
	const openFiles = () => (files ??= (options.readOpenFiles ?? readOpenFiles)(root));

	for (const candidate of candidates) {
		const outcome = sweepOne(candidate, view, openFiles);

		if (outcome.kind === "removed") removed.push(candidate.folder);
		else if (outcome.kind === "kept") options.onKept?.(candidate.folder, outcome.reason);
	}

	return removed;
}
