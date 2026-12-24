import { spawnSync } from "node:child_process";
import { closeSync, openSync, readdirSync, type Stats, statSync } from "node:fs";

const PS_TIMEOUT_MS = 2000;

const LSOF_TIMEOUT_MS = 10_000;

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

const MS_PER_SECOND = 1000;

// WARNING: `ps` rounds elapsed time down to whole seconds: a process counts as older than a file only beyond this margin.
const START_MARGIN_MS = 2000;

const ELAPSED = /^(?:(?:(\d+)-)?(\d{2,}):)?(\d{2,}):(\d{2})$/;

const SECONDS_PER_MINUTE = 60;

const SECONDS_PER_HOUR = 3600;

const SECONDS_PER_DAY = 86_400;

interface UnreadableProcess {
	pid: number;
	startedAt: number | undefined;
}

export interface OpenFiles {
	open: Map<string, number>;
	byInodeOnly: boolean;
	unreadable: UnreadableProcess[];
	failure?: string;
}

export type OpenFilesReader = (scope: string) => OpenFiles;

function fsCode(error: Error) {
	return "code" in error ? String(error.code) : undefined;
}

function currentUid() {
	const uid = process.getuid?.();

	if (uid === undefined) throw new Error("job logs: this platform reports no user id (process.getuid)");

	return uid;
}

function parseElapsedMs(text: string) {
	const match = ELAPSED.exec(text);

	if (!match) return undefined;
	const [, days, hours, minutes, seconds] = match;

	return (
		(Number(days ?? 0) * SECONDS_PER_DAY +
			Number(hours ?? 0) * SECONDS_PER_HOUR +
			Number(minutes) * SECONDS_PER_MINUTE +
			Number(seconds)) *
		MS_PER_SECOND
	);
}

// WARNING: a pid ps does not list, or a ps that fails, keeps no start time, so that process stays an uncertainty.
function processStarts(pids: readonly number[]) {
	const starts = new Map<number, number>();

	const result = spawnSync("ps", ["-o", "pid=", "-o", "etime=", "-p", pids.join(",")], {
		encoding: "utf8",
		timeout: PS_TIMEOUT_MS,
		env: { ...process.env, LC_ALL: "C" },
	});

	const now = Date.now();

	if (result.error !== undefined) return starts;

	for (const line of result.stdout.split("\n")) {
		const [pid, elapsed] = line.trim().split(/\s+/);
		const elapsedMs = elapsed === undefined ? undefined : parseElapsedMs(elapsed);

		if (pid !== undefined && /^\d+$/.test(pid) && elapsedMs !== undefined) starts.set(Number(pid), now - elapsedMs);
	}

	return starts;
}

function withStarts(pids: readonly number[]) {
	if (pids.length === 0) return [] satisfies UnreadableProcess[];
	const starts = processStarts(pids);

	return pids.map((pid) => ({ pid, startedAt: starts.get(pid) }) satisfies UnreadableProcess);
}

function procFds(pid: string) {
	try {
		return readdirSync(`/proc/${pid}/fd`);
	} catch (error) {
		if ((error instanceof Error ? fsCode(error) : undefined) === "ENOENT") return [];

		return undefined;
	}
}

// WARNING: Linux: every process of this user, each open file by device and inode; an unreadable process is an uncertainty.
function scanProcOpenFiles() {
	const uid = currentUid();
	const open = new Map<string, number>();
	const unreadable: number[] = [];

	for (const name of readdirSync("/proc")) {
		if (!/^\d+$/.test(name)) continue;
		let owner: number;

		try {
			owner = statSync(`/proc/${name}`).uid;
		} catch (error) {
			if ((error instanceof Error ? fsCode(error) : undefined) === "ENOENT") continue;
			unreadable.push(Number(name));

			continue;
		}

		if (owner !== uid) continue;
		const fds = procFds(name);

		if (fds === undefined) {
			unreadable.push(Number(name));

			continue;
		}

		for (const fd of fds) {
			try {
				const stats = statSync(`/proc/${name}/fd/${fd}`);

				open.set(`${stats.dev}:${stats.ino}`, Number(name));
			} catch (error) {
				if ((error instanceof Error ? fsCode(error) : undefined) === "ENOENT") continue;

				if (!unreadable.includes(Number(name))) unreadable.push(Number(name));
			}
		}
	}

	const files: OpenFiles = { open, byInodeOnly: false, unreadable: withStarts(unreadable) };

	return files;
}

function unknownOpenFiles(failure: string) {
	const files: OpenFiles = { open: new Map(), byInodeOnly: true, unreadable: [], failure };

	return files;
}

// WARNING: lsof exits 1 also with results, so its list counts only when it names this process's own handle on the scope.
export function scanLsofOpenFiles(scope: string) {
	let sentinel: number;

	try {
		sentinel = openSync(scope, "r");
	} catch (error) {
		if (!(error instanceof Error)) throw error;

		return unknownOpenFiles(`the folder ${scope} could not be opened for lsof: ${error.message}`);
	}

	try {
		const scopeInode = statSync(scope).ino;

		const result = spawnSync("lsof", ["-w", "-n", "-P", "-F", "pi", "+D", scope], {
			encoding: "utf8",
			timeout: LSOF_TIMEOUT_MS,
			maxBuffer: MAX_OUTPUT_BYTES,
			env: { ...process.env, LC_ALL: "C" },
		});

		if (result.error !== undefined) return unknownOpenFiles(`lsof could not run: ${result.error.message}`);

		if (result.signal !== null) return unknownOpenFiles(`lsof ended by ${result.signal}`);
		const open = new Map<string, number>();
		let pid: number | undefined;
		let listedOwnHandle = false;

		for (const line of result.stdout.split("\n")) {
			if (line.startsWith("p")) pid = Number(line.slice(1));
			else if (line.startsWith("i") && pid !== undefined) {
				open.set(line.slice(1), pid);

				if (pid === process.pid && line.slice(1) === String(scopeInode)) listedOwnHandle = true;
			}
		}

		if (!listedOwnHandle) {
			return unknownOpenFiles("lsof did not list this process's own open folder, so its list is not complete");
		}

		const files: OpenFiles = { open, byInodeOnly: true, unreadable: [] };

		return files;
	} finally {
		closeSync(sentinel);
	}
}

function procReadable() {
	try {
		readdirSync(`/proc/${process.pid}/fd`);

		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error) return false;

		throw error;
	}
}

// WARNING: one scan per cleanup pass, never per file and never on a job's start; the platform branch is chosen here only.
export function readOpenFiles(scope: string) {
	try {
		return procReadable() ? scanProcOpenFiles() : scanLsofOpenFiles(scope);
	} catch (error) {
		if (!(error instanceof Error)) throw error;

		return unknownOpenFiles(`the open files could not be read: ${error.message}`);
	}
}

// WARNING: a writer inherits its log from the job, so a process that started before the file existed cannot hold it that way.
export function openFileReason(files: OpenFiles, path: string, stats: Pick<Stats, "dev" | "ino" | "birthtimeMs">) {
	if (files.failure !== undefined) return `it cannot be proven that no process has ${path} open: ${files.failure}`;
	const pid = files.open.get(files.byInodeOnly ? String(stats.ino) : `${stats.dev}:${stats.ino}`);

	if (pid !== undefined) return `the process ${pid} still has ${path} open`;
	const born = stats.birthtimeMs > 0 ? stats.birthtimeMs : undefined;

	const unproven = files.unreadable.find(
		(item) => born === undefined || item.startedAt === undefined || item.startedAt > born - START_MARGIN_MS,
	);

	if (unproven !== undefined) {
		return `the open files of the process ${unproven.pid} of this user cannot be read, so it may have ${path} open`;
	}

	return undefined;
}
