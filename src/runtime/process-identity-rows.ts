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
