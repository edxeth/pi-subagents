import { execFile } from "node:child_process";
import { Type } from "typebox";
import { Value } from "typebox/value";

export type ProcessProbe = Pick<NodeJS.Process, "platform" | "kill">;

export type ProcessTableReader = (args: readonly string[]) => Promise<string>;

export interface ProcessGroupInspectorOptions {
	processProbe?: ProcessProbe;
	readProcessTable?: ProcessTableReader;
}

type ExistingGroupState = "zombies-only" | "live" | "unconfirmed";

export interface ProcessGroupInspector {
	groupExists(pid: number): boolean;
	knownStopped(pid: number): boolean;
	mayHaveLiveMembers(pid: number): Promise<boolean>;
}

const MISSING_PROCESS_SCHEMA = Type.Object({ code: Type.Literal("ESRCH") });

const MISSING_COMMAND_SCHEMA = Type.Object({ code: Type.Literal("ENOENT") });

export const PS_ARGS = ["-A", "-o", "pgid=", "-o", "stat="] as const;

const PS_ROW = /^\s*(\d+)\s+(\S+)\s*$/;

export const PS_IDENTITY_ARGS = ["-A", "-o", "pid=", "-o", "pgid=", "-o", "etime=", "-o", "stat="] as const;

const PS_IDENTITY_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/;

const ELAPSED = /^(?:(?:(\d+)-)?(\d{2,}):)?(\d{2,}):(\d{2})$/;

const SECONDS_PER_MINUTE = 60;

const SECONDS_PER_HOUR = 3600;

const SECONDS_PER_DAY = 86_400;

const MS_PER_SECOND = 1000;

export const START_TIME_TOLERANCE_MS = 5000;

export interface ProcessRow {
	pid: number;
	pgid: number;
	elapsedSeconds: number;
	stat: string;
}

function parseElapsedSeconds(text: string) {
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

export function readProcessRows(table: string) {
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

export function startedNear(row: ProcessRow, startedAt: number, now: number) {
	return Math.abs(now - row.elapsedSeconds * MS_PER_SECOND - startedAt) <= START_TIME_TOLERANCE_MS;
}

const ZOMBIE_STAT_PREFIX = "Z";

const PS_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["linux", "darwin"]);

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

export async function readProcessGroup(pid: number, readProcessTable: ProcessTableReader = readProcessTableWithPs) {
	const output = await readProcessTable(["-o", "pgid=", "-p", String(pid)]);
	const text = output.trim();
	const pgid = Number(text);

	if (!/^\d+$/.test(text) || pgid <= 0) {
		throw new Error(`ps -o pgid= -p ${pid} printed ${JSON.stringify(text)}, not a process group id`);
	}

	return pgid;
}

export function rememberProcessFact(read: () => Promise<number>) {
	let remembered: Promise<number> | undefined;

	return () => {
		remembered ??= read().catch((error: Error) => {
			remembered = undefined;
			throw error;
		});

		return remembered;
	};
}

export const readOwnProcessGroup = rememberProcessFact(() => readProcessGroup(process.pid));

export async function readProcessStart(pid: number, readProcessTable: ProcessTableReader = readProcessTableWithPs) {
	const output = await readProcessTable(["-o", "etime=", "-p", String(pid)]);
	const text = output.trim();
	const elapsedSeconds = parseElapsedSeconds(text);

	if (elapsedSeconds === undefined) {
		throw new Error(`ps -o etime= -p ${pid} printed ${JSON.stringify(text)}, not an elapsed time`);
	}

	return Date.now() - elapsedSeconds * MS_PER_SECOND;
}

export function readGroupStats(table: string, groupId: number) {
	const stats: string[] = [];

	for (const line of table.split("\n")) {
		if (line.trim() === "") continue;
		const row = PS_ROW.exec(line);

		if (!row) return undefined;

		if (Number(row[1]) === groupId) stats.push(row[2]);
	}

	return stats;
}

function classifyGroupStats(stats: readonly string[]) {
	if (stats.length === 0) return "unconfirmed";

	return stats.every((stat) => stat.startsWith(ZOMBIE_STAT_PREFIX)) ? "zombies-only" : "live";
}

export function createProcessGroupInspector(options: ProcessGroupInspectorOptions = {}) {
	const processProbe = options.processProbe ?? process;
	const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
	let psMissing = false;
	let cached: { pid: number; at: number; state: ExistingGroupState } | undefined;
	let inFlight: { pid: number; scan: Promise<ExistingGroupState> } | undefined;

	const groupExists = (pid: number) => {
		try {
			processProbe.kill(processProbe.platform === "win32" ? pid : -pid, 0);

			return true;
		} catch (error) {
			return !Value.Check(MISSING_PROCESS_SCHEMA, error);
		}
	};

	const scanGroup = async (pid: number) => {
		if (psMissing || !PS_PLATFORMS.has(processProbe.platform)) return "unconfirmed";

		try {
			const stats = readGroupStats(await readProcessTable(PS_ARGS), pid);

			return stats ? classifyGroupStats(stats) : "unconfirmed";
		} catch (error) {
			if (Value.Check(MISSING_COMMAND_SCHEMA, error)) psMissing = true;

			return "unconfirmed";
		}
	};

	const classifyExistingGroup = (pid: number) => {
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
	} satisfies ProcessGroupInspector;
}
