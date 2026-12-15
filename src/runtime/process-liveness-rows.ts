import { execFile } from "node:child_process";
import { parseElapsedSeconds } from "./process-identity-rows.ts";

const PS_TIMEOUT_MS = 2000;

const MS_PER_SECOND = 1000;

const PS_ROW = /^\s*(\d+)\s+(\S+)\s+(\S+)\s*$/;

export interface ProcessLivenessRow {
	pid: number;
	startedAt: number;
	zombie: boolean;
}

export type ProcessLivenessReader = (pids: readonly number[]) => Promise<ProcessLivenessRow[] | undefined>;

function exitedWithNoMatch(error: Error & { code?: unknown }, stdout: string, stderr: string) {
	return error.code === 1 && stdout.trim() === "" && stderr.trim() === "";
}

function parseRows(stdout: string, now: number) {
	const rows: ProcessLivenessRow[] = [];

	for (const line of stdout.split("\n")) {
		if (line.trim() === "") continue;
		const match = PS_ROW.exec(line);
		const seconds = match?.[2] === undefined ? undefined : parseElapsedSeconds(match[2]);

		if (!match || seconds === undefined) return undefined;
		rows.push({
			pid: Number(match[1]),
			startedAt: now - seconds * MS_PER_SECOND,
			zombie: (match[3] ?? "").startsWith("Z"),
		});
	}

	return rows;
}

// WARNING: undefined means the table could not be read, which a caller must not take as "nothing runs"; procps and macOS ps exit 1 with no output when no listed pid exists.
export const readProcessLivenessRows: ProcessLivenessReader = (pids) =>
	new Promise((resolve) => {
		// WARNING: read the clock before ps samples: etime is whole seconds rounded down, so a start computed from an earlier now is at most 1 s late and never later.
		const sampledBefore = Date.now();

		execFile(
			"ps",
			["-o", "pid=", "-o", "etime=", "-o", "stat=", "-p", pids.join(",")],
			{ encoding: "utf8", timeout: PS_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C" }, windowsHide: true },
			(error, stdout, stderr) => {
				if (error && !exitedWithNoMatch(error, stdout, stderr)) {
					resolve(undefined);

					return;
				}

				resolve(parseRows(stdout, sampledBefore));
			},
		);
	});
