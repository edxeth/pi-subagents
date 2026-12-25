import { execFile, type ExecFileException } from "node:child_process";

export type ProcessTableReader = (args: readonly string[]) => Promise<string>;

const IDENTITY_COLUMNS = ["-o", "pid=", "-o", "pgid=", "-o", "etime=", "-o", "stat="] as const;

export const PS_IDENTITY_ARGS = ["-A", ...IDENTITY_COLUMNS] as const;

const PS_IDENTITY_ROW = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+)\s*$/;

const ELAPSED = /^(?:(?:(\d+)-)?(\d{2,}):)?(\d{2,}):(\d{2})$/;

const SECONDS_PER_MINUTE = 60;

const SECONDS_PER_HOUR = 3600;

const SECONDS_PER_DAY = 86_400;

const MS_PER_SECOND = 1000;

const PS_TIMEOUT_MS = 2000;

const PS_MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

const ZOMBIE_STAT_PREFIX = "Z";

export const START_TIME_TOLERANCE_MS = 5000;

export interface ProcessRow {
	pid: number;
	pgid: number;
	elapsedSeconds: number;
	stat: string;
}

export interface ProcessLivenessRow {
	pid: number;
	startedAt: number;
	zombie: boolean;
}

export type ProcessLivenessReader = (pids: readonly number[]) => Promise<ProcessLivenessRow[] | undefined>;

function runPs(args: readonly string[]) {
	return new Promise<{ error: ExecFileException | null; stdout: string; stderr: string }>((resolve) => {
		execFile(
			"ps",
			[...args],
			{
				encoding: "utf8",
				timeout: PS_TIMEOUT_MS,
				maxBuffer: PS_MAX_OUTPUT_BYTES,
				env: { ...process.env, LC_ALL: "C" },
				windowsHide: true,
			},
			(error, stdout, stderr) => resolve({ error, stdout, stderr }),
		);
	});
}

export const readProcessTableWithPs: ProcessTableReader = async (args) => {
	const { error, stdout } = await runPs(args);

	if (error) throw error;

	return stdout;
};

export function isZombieStat(stat: string) {
	return stat.startsWith(ZOMBIE_STAT_PREFIX);
}

export function parseElapsedSeconds(text: string) {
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

// WARNING: one line that does not parse makes the whole table unreadable: a skipped line could hide a live process.
export function parseTableRows<Row>(table: string, parseRow: (line: string) => Row | undefined) {
	const rows: Row[] = [];

	for (const line of table.split("\n")) {
		if (line.trim() === "") continue;
		const row = parseRow(line);

		if (row === undefined) return undefined;
		rows.push(row);
	}

	return rows;
}

function parseIdentityRow(line: string) {
	const row = PS_IDENTITY_ROW.exec(line);
	const elapsedSeconds = row ? parseElapsedSeconds(row[3]) : undefined;

	if (!row || elapsedSeconds === undefined) return undefined;

	return { pid: Number(row[1]), pgid: Number(row[2]), elapsedSeconds, stat: row[4] } satisfies ProcessRow;
}

export function readProcessRows(table: string) {
	return parseTableRows(table, parseIdentityRow);
}

function startOf(row: ProcessRow, sampledAt: number) {
	return sampledAt - row.elapsedSeconds * MS_PER_SECOND;
}

export function startedNear(row: ProcessRow, startedAt: number, now: number) {
	return Math.abs(startOf(row, now) - startedAt) <= START_TIME_TOLERANCE_MS;
}

// WARNING: undefined means the table could not be read, which a caller must not take as "nothing runs"; procps and macOS ps exit 1 with no output when no listed pid exists.
export const readProcessLivenessRows: ProcessLivenessReader = async (pids) => {
	// WARNING: read the clock before ps samples: etime is whole seconds rounded down, so a start computed from an earlier now is at most 1 s late and never later.
	const sampledBefore = Date.now();
	const { error, stdout, stderr } = await runPs([...IDENTITY_COLUMNS, "-p", pids.join(",")]);
	const noneListed = error?.code === 1 && stdout.trim() === "" && stderr.trim() === "";

	if (error && !noneListed) return undefined;

	return readProcessRows(stdout)?.map((row) => ({
		pid: row.pid,
		startedAt: startOf(row, sampledBefore),
		zombie: isZombieStat(row.stat),
	}));
};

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
