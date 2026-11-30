import { randomBytes } from "node:crypto";
import { type Dirent, lstatSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { liveMembers } from "./background-job-group.ts";
import { listJobs } from "./background-jobs.ts";
import {
	checkPrivateFolder,
	CREATING_PREFIX,
	currentSessionJobLogFolder,
	DELETING_PREFIX,
	forgetSessionJobLogFolder,
	isFolderName,
	JOB_LOGS_MAX_BYTES,
	jobLogTempRoot,
} from "./job-log-folders.ts";
import {
	type Birth,
	CREATOR_HOLDER,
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
} from "./process-group-liveness.ts";

export const JOB_LOG_PRUNE_GRACE_MS = 60 * 1000;

const LOG_FILE = /\.log$/;

const ZOMBIE_STAT_PREFIX = "Z";

const CLAIM_BYTES = 4;

const BIRTH = Type.Object({ pid: Type.Integer({ minimum: 1 }), startedAt: Type.Number() });

const JOB_LOG_HOLDER = Type.Object({
	version: Type.Literal(1),
	starter: BIRTH,
	group: Type.Optional(BIRTH),
	groupPending: Type.Optional(Type.Literal(true)),
	recordsDir: Type.Optional(Type.String()),
});

function parseHolder(raw: string) {
	let parsed: unknown;

	try {
		parsed = JSON.parse(raw);
	} catch (error) {
		if (error instanceof SyntaxError) return undefined;

		throw error;
	}

	return Value.Check(JOB_LOG_HOLDER, parsed) ? (parsed satisfies JobLogHolder) : undefined;
}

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

function holderKeepReason(name: string, raw: string, view: ProcessView) {
	const holder = parseHolder(raw);

	if (holder === undefined) return `the holder ${name} cannot be read, so its writer is not proven gone`;

	if (holder.starter.pid !== view.ownPid) return writerKeepReason(name, holder, view);

	// WARNING: this process removes only folders it no longer uses, so its own creator holder never keeps one.
	if (name === CREATOR_HOLDER) return undefined;

	return `the job of the holder ${name} was started by this process and is not proven ended`;
}

function recordsDirsOf(holders: ReadonlyMap<string, string>) {
	return [...holders.values()].flatMap((raw) => {
		const dir = parseHolder(raw)?.recordsDir;

		return dir === undefined || dir === "" ? [] : [dir];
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

function entriesOf(dir: string) {
	try {
		return readdirSync(dir, { withFileTypes: true });
	} catch (error) {
		if (error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
			return [] satisfies Dirent[];
		}

		throw error;
	}
}

function subfolders(dir: string) {
	return entriesOf(dir)
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(dir, entry.name));
}

function logsIn(folder: string) {
	return entriesOf(folder).flatMap((entry) => {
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

export function pruneAllJobLogs(now: number, keepAlso: readonly string[] = []) {
	const root = jobLogTempRoot();

	if (!rootExists(root)) return [];

	const keep = new Set(
		listJobs().flatMap((job) => (job.state === "running" || job.leftovers !== undefined ? [job.logPath] : [])),
	);

	for (const path of keepAlso) keep.add(path);

	return pruneJobLogs(root, now, { keep });
}

async function readRows(readProcessTable: ProcessTableReader) {
	try {
		return readProcessRows(await readProcessTable(PS_IDENTITY_ARGS));
	} catch (error) {
		if (error instanceof Error) return undefined;

		throw error;
	}
}

function keepReasonOf(holders: ReadonlyMap<string, string>, view: ProcessView) {
	for (const [name, raw] of holders) {
		const reason = holderKeepReason(name, raw, view);

		if (reason !== undefined) return reason;
	}

	return undefined;
}

function isFsCode(error: Error, code: string) {
	return "code" in error && error.code === code;
}

// WARNING: `.deleting-<claimer pid>-<folder>-<8 hex>`: a sweep leaves the claim of a claimer that still runs alone.
const CLAIMED_NAME = /^(\d+)-(.+)-[0-9a-f]{8}$/;

function claimedName(folder: string, claimer: number) {
	return `${DELETING_PREFIX}${claimer}-${basename(folder)}-${randomBytes(CLAIM_BYTES).toString("hex")}`;
}

function parseClaimed(name: string) {
	const match = CLAIMED_NAME.exec(name.slice(DELETING_PREFIX.length));
	const claimer = Number(match?.[1]);
	const original = match?.[2];

	return {
		claimer: Number.isSafeInteger(claimer) && claimer > 0 ? claimer : undefined,
		original: original !== undefined && isFolderName(original) && !original.startsWith(".") ? original : undefined,
	};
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
function claimAndRemove(folder: string, before: ReadonlyMap<string, string>, claimer: number) {
	const claimed = join(dirname(folder), claimedName(folder, claimer));

	try {
		renameSync(folder, claimed);
	} catch (error) {
		if (error instanceof Error && isFsCode(error, "ENOENT")) return undefined;

		throw error;
	}

	let after: Map<string, string>;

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

function needsProcessTable(holders: ReadonlyMap<string, string>, ownPid: number) {
	return [...holders].some(([name, raw]) => name !== CREATOR_HOLDER || parseHolder(raw)?.starter.pid !== ownPid);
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

function sessionEndRemovalWarning(removal: SessionEndRemoval) {
	if (removal.kind !== "kept") return undefined;

	return `[pi-subagents] kept the job log folder ${removal.folder} at the session's end: ${removal.reason}; the sweep at a later session start removes it once that is proven over`;
}

export async function removeSessionJobLogsAtEnd(warn: (message: string) => void, options: JobLogFolderOptions = {}) {
	try {
		const warning = sessionEndRemovalWarning(await removeSessionJobLogFolder(options));

		if (warning !== undefined) warn(warning);
	} catch (error) {
		warn(
			`[pi-subagents] the session's job log folder could not be removed at its end: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

type SweepCandidate =
	| { kind: "creating"; folder: string; pid: number | undefined }
	| { kind: "deleting" | "session"; folder: string; holders: Map<string, string> };

function sweepCandidate(folder: string) {
	const name = basename(folder);

	if (name.startsWith(CREATING_PREFIX)) {
		const pid = Number(/^(\d+)-/.exec(name.slice(CREATING_PREFIX.length))?.[1]);

		return {
			kind: "creating",
			folder,
			pid: Number.isSafeInteger(pid) && pid > 0 ? pid : undefined,
		} satisfies SweepCandidate;
	}

	const kind = name.startsWith(DELETING_PREFIX) ? "deleting" : "session";

	return { kind, folder, holders: readHolders(folder) } satisfies SweepCandidate;
}

function listedAlive(pid: number, view: ProcessView) {
	return view.rows?.some((row) => row.pid === pid && !row.stat.startsWith(ZOMBIE_STAT_PREFIX)) !== false;
}

type SweepOutcome = { kind: "removed" } | { kind: "left" } | { kind: "kept"; reason: string };

// WARNING: a claim of a gone claimer (or of this process, whose claims span no await) was cut short: removed when nothing holds it, else put back under its name.
function sweepClaimed(folder: string, holders: ReadonlyMap<string, string>, view: ProcessView, files: () => OpenFiles) {
	const { claimer, original } = parseClaimed(basename(folder));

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

	if (candidate.kind === "deleting") return sweepClaimed(candidate.folder, candidate.holders, view, files);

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
