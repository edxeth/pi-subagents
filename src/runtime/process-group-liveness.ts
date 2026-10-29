import { execFile } from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";

export type ProcessProbe = Pick<NodeJS.Process, "platform" | "kill">;

/** Runs `ps` with these arguments and returns its stdout. Rejects when `ps` cannot run. */
export type ProcessTableReader = (args: readonly string[]) => Promise<string>;

export interface ProcessGroupInspectorOptions {
	processProbe?: ProcessProbe;
	readProcessTable?: ProcessTableReader;
}

/**
 * What `ps` says about a group the kernel still reports as existing.
 *
 * `unconfirmed` means `ps` could not tell, so live members may remain. Only
 * `zombies-only` proves the group is finished.
 */
type ExistingGroupState = "zombies-only" | "live" | "unconfirmed";

export interface ProcessGroupInspector {
	/** Node probe only: false once the kernel reports no such group. */
	groupExists(pid: number): boolean;
	/**
	 * Synchronous: true only when the group is already proven stopped (gone, or
	 * known from an earlier scan to hold only zombies). Never waits for `ps`, so
	 * a shutdown deadline can call it without being delayed by a slow scan.
	 */
	knownStopped(pid: number): boolean;
	/**
	 * True while a member of the group may still be running. A group that holds
	 * only zombies (exited, never reaped by their new parent) cannot run or
	 * spend budget, and no signal removes it, so it counts as finished.
	 */
	mayHaveLiveMembers(pid: number): Promise<boolean>;
}

const MISSING_PROCESS_SCHEMA = Type.Object({ code: Type.Literal("ESRCH") });

const MISSING_COMMAND_SCHEMA = Type.Object({ code: Type.Literal("ENOENT") });

/**
 * One portable `ps` listing: `-A` and `-o name=` mean the same on Linux
 * procps and on macOS/BSD ps. Each row is `<pgid> <stat>`. A stat that starts
 * with `Z` is a zombie on both.
 */
export const PS_ARGS = ["-A", "-o", "pgid=", "-o", "stat="] as const;

const PS_ROW = /^\s*(\d+)\s+(\S+)\s*$/;

/**
 * One listing of every process with the facts that identify it: `-A -o pid=
 * -o pgid= -o etime= -o stat=`, the same on Linux procps and macOS/BSD ps.
 * `etime` is the time since the process started as `[[dd-]hh:]mm:ss`, a
 * duration, so it does not depend on the time zone or locale the way a
 * printed start time (`lstart`) does.
 */
export const PS_IDENTITY_ARGS = ["-A", "-o", "pid=", "-o", "pgid=", "-o", "etime=", "-o", "stat="] as const;

const PS_IDENTITY_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/;

/** `[[dd-]hh:]mm:ss`; macOS prints `60:00` at exactly one hour and `24:00:00` at one day, so hours and minutes may exceed two digits. */
const ELAPSED = /^(?:(?:(\d+)-)?(\d{2,}):)?(\d{2,}):(\d{2})$/;

const SECONDS_PER_MINUTE = 60;

const SECONDS_PER_HOUR = 3600;

const SECONDS_PER_DAY = 86_400;

const MS_PER_SECOND = 1000;

/**
 * How far a process's start, computed from its `etime`, may lie from the
 * recorded one and still be the same process: `etime` has whole seconds,
 * the record is taken around the spawn, and a clock step of a few seconds
 * must not break the match. A reused pid starts at another time by far
 * more than this.
 */
export const START_TIME_TOLERANCE_MS = 5000;

/** One process as `PS_IDENTITY_ARGS` lists it. */
export interface ProcessRow {
	pid: number;
	pgid: number;
	/** Whole seconds since the process started. */
	elapsedSeconds: number;
	/** A stat that starts with `Z` is a zombie. */
	stat: string;
}

/** `[[dd-]hh:]mm:ss` as seconds; undefined for any other text. */
function parseElapsedSeconds(text: string): number | undefined {
	const match = ELAPSED.exec(text);

	if (!match) return undefined;
	const [, days, hours, minutes, seconds] = match;

	return (
		Number(days ?? 0) * SECONDS_PER_DAY +
		Number(hours ?? 0) * SECONDS_PER_HOUR +
		Number(minutes) * SECONDS_PER_MINUTE +
		Number(seconds)
	);
}

/** Every row of a `PS_IDENTITY_ARGS` listing, or undefined when a row cannot be read. */
export function readProcessRows(table: string): ProcessRow[] | undefined {
	const rows: ProcessRow[] = [];

	for (const line of table.split("\n")) {
		if (line.trim() === "") continue;
		const row = PS_IDENTITY_ROW.exec(line);
		const elapsedSeconds = row ? parseElapsedSeconds(row[3]) : undefined;

		if (!row || elapsedSeconds === undefined) return undefined;
		rows.push({ pid: Number(row[1]), pgid: Number(row[2]), elapsedSeconds, stat: row[4] });
	}

	return rows;
}

/**
 * Whether the listed process is the one that was recorded as started at
 * `startedAt`: its start, computed from its elapsed time, lies within the
 * tolerance. A pid alone names a number the kernel reuses; the birth makes
 * it an identity.
 */
export function startedNear(row: ProcessRow, startedAt: number, now: number): boolean {
	return Math.abs(now - row.elapsedSeconds * MS_PER_SECOND - startedAt) <= START_TIME_TOLERANCE_MS;
}

const ZOMBIE_STAT_PREFIX = "Z";

const PS_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["linux", "darwin"]);

/** A `ps` scan lists every process, so repeat it at most this often per inspector. */
const PS_REFRESH_MS = 250;

const PS_TIMEOUT_MS = 2000;

const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export const readProcessTableWithPs: ProcessTableReader = (args) =>
	new Promise((resolve, reject) => {
		execFile(
			"ps",
			[...args],
			{ encoding: "utf8", timeout: PS_TIMEOUT_MS, maxBuffer: PS_MAX_OUTPUT_BYTES, windowsHide: true },
			(error, stdout) => {
				if (error) reject(error);
				else resolve(stdout);
			},
		);
	});

/**
 * The process group of one process. Node cannot read its own group, so this
 * asks `ps -o pgid= -p <pid>`, which Linux procps and macOS/BSD ps both
 * answer with the bare number. Rejects when `ps` cannot run or prints
 * anything else.
 */
export async function readProcessGroup(
	pid: number,
	readProcessTable: ProcessTableReader = readProcessTableWithPs,
): Promise<number> {
	const output = await readProcessTable(["-o", "pgid=", "-p", String(pid)]);
	const text = output.trim();
	const pgid = Number(text);

	if (!/^\d+$/.test(text) || pgid <= 0) {
		throw new Error(`ps -o pgid= -p ${pid} printed ${JSON.stringify(text)}, not a process group id`);
	}

	return pgid;
}

/**
 * `read`, run at most once while it succeeds: concurrent callers share one
 * read, a successful answer is kept, and a failed read is forgotten so the
 * next call reads again. For a fact of a process that cannot change, such
 * as this process's own group or start.
 */
export function rememberProcessFact(read: () => Promise<number>): () => Promise<number> {
	let remembered: Promise<number> | undefined;

	return () => {
		remembered ??= read().catch((error: Error) => {
			remembered = undefined;
			throw error;
		});

		return remembered;
	};
}

/** This process's group, read once per process (the sweep and the worktree launch share it). */
export const readOwnProcessGroup = rememberProcessFact(() => readProcessGroup(process.pid));

/**
 * When the process started, in milliseconds since the epoch, computed from
 * the elapsed time `ps -o etime= -p <pid>` prints: the clock the identity
 * rows (`PS_IDENTITY_ARGS`) and `startedNear` use, so a record written with
 * this value matches its process later. The process's own view of its start
 * (`process.uptime()`) is not the same fact: a wrapper that does work and
 * then `exec`s the process keeps the pid and the kernel's start time, and
 * the two differ by the wrapper's run time. The value is a projection onto
 * the wall clock of this moment, so it is read when it is recorded, never
 * kept: a clock step after the read would make a kept value stale while a
 * value read later is not. Rejects when `ps` cannot run or prints
 * anything else.
 */
export async function readProcessStart(
	pid: number,
	readProcessTable: ProcessTableReader = readProcessTableWithPs,
): Promise<number> {
	const output = await readProcessTable(["-o", "etime=", "-p", String(pid)]);
	const text = output.trim();
	const elapsedSeconds = parseElapsedSeconds(text);

	if (elapsedSeconds === undefined) {
		throw new Error(`ps -o etime= -p ${pid} printed ${JSON.stringify(text)}, not an elapsed time`);
	}

	return Date.now() - elapsedSeconds * MS_PER_SECOND;
}

/** The `stat` of every process in the group, or undefined when a row cannot be read. */
export function readGroupStats(table: string, groupId: number): string[] | undefined {
	const stats: string[] = [];

	for (const line of table.split("\n")) {
		if (line.trim() === "") continue;
		const row = PS_ROW.exec(line);

		if (!row) return undefined;

		if (Number(row[1]) === groupId) stats.push(row[2]);
	}

	return stats;
}

function classifyGroupStats(stats: readonly string[]): ExistingGroupState {
	// The kernel reports the group, so an empty list means this `ps` view is incomplete.
	if (stats.length === 0) return "unconfirmed";

	return stats.every((stat) => stat.startsWith(ZOMBIE_STAT_PREFIX)) ? "zombies-only" : "live";
}

/**
 * Node's group probe cannot tell a live process from a zombie: `kill(-pgid, 0)`
 * succeeds for both. When the probe says the group exists, `ps` separates them
 * on Linux and macOS. Where `ps` is missing, fails, or prints something this
 * parser does not know, the answer stays "may be live" rather than guessed.
 */
export function createProcessGroupInspector(options: ProcessGroupInspectorOptions = {}): ProcessGroupInspector {
	const processProbe = options.processProbe ?? process;
	const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
	let psMissing = false;
	let cached: { pid: number; at: number; state: ExistingGroupState } | undefined;
	let inFlight: { pid: number; scan: Promise<ExistingGroupState> } | undefined;

	const groupExists = (pid: number): boolean => {
		try {
			processProbe.kill(processProbe.platform === "win32" ? pid : -pid, 0);

			return true;
		} catch (error) {
			return !Value.Check(MISSING_PROCESS_SCHEMA, error);
		}
	};

	const scanGroup = async (pid: number): Promise<ExistingGroupState> => {
		if (psMissing || !PS_PLATFORMS.has(processProbe.platform)) return "unconfirmed";

		try {
			const stats = readGroupStats(await readProcessTable(PS_ARGS), pid);

			return stats ? classifyGroupStats(stats) : "unconfirmed";
		} catch (error) {
			if (Value.Check(MISSING_COMMAND_SCHEMA, error)) psMissing = true;

			return "unconfirmed";
		}
	};

	const classifyExistingGroup = (pid: number): Promise<ExistingGroupState> => {
		// A zombie never runs again, so that answer holds; any other answer ages.
		if (cached?.pid === pid && (cached.state === "zombies-only" || Date.now() - cached.at < PS_REFRESH_MS)) {
			return Promise.resolve(cached.state);
		}

		if (inFlight?.pid === pid) return inFlight.scan;

		const scan = scanGroup(pid).then((state) => {
			cached = { pid, at: Date.now(), state };
			inFlight = undefined;

			return state;
		});

		inFlight = { pid, scan };

		return scan;
	};

	return {
		groupExists,
		knownStopped(pid) {
			if (!groupExists(pid)) return true;

			return cached?.pid === pid && cached.state === "zombies-only";
		},
		async mayHaveLiveMembers(pid) {
			if (!groupExists(pid)) return false;

			return (await classifyExistingGroup(pid)) !== "zombies-only";
		},
	};
}
