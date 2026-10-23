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
 * next call reads again. For a group that cannot change, such as this
 * process's own.
 */
export function rememberProcessGroup(read: () => Promise<number>): () => Promise<number> {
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
export const readOwnProcessGroup = rememberProcessGroup(() => readProcessGroup(process.pid));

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
