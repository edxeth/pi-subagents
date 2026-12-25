import { hasErrorCode } from "../error-code.ts";
import { createProcessGroupInspector, type ProcessGroupInspector } from "../process/process-group-liveness.ts";
import { armGroupKill } from "../process/process-group-stop.ts";
import {
	isZombieStat,
	type ProcessRow,
	type ProcessTableReader,
	PS_IDENTITY_ARGS,
	readProcessRows,
	readProcessTableWithPs,
	startedNear,
} from "../process/process-table.ts";
import type { Birth } from "./log/job-log-holders.ts";

export type Leftovers = { kind: "processes"; members: Birth[] } | { kind: "unconfirmed" };

export interface ProcessTools {
	inspector: ProcessGroupInspector;
	readRows: () => Promise<ProcessRow[] | undefined>;
}

export type ProcessToolsLoader = () => Promise<ProcessTools>;

export const JOB_STOP_ESCALATION_MS = 2000;

export const STOP_VERDICT_MS = JOB_STOP_ESCALATION_MS + 500;

const GROUP_POLL_MS = 50;

const MS_PER_SECOND = 1000;

export function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (!hasErrorCode(error, "ESRCH")) throw error;
	}
}

export const { groupExists } = createProcessGroupInspector();

export async function stopGroup(pid: number, inspector: ProcessGroupInspector) {
	let escalation: ReturnType<typeof setTimeout> | undefined;
	let giveUp: ReturnType<typeof setTimeout> | undefined;

	try {
		escalation = armGroupKill(pid, inspector, (signal) => signalGroup(pid, signal), JOB_STOP_ESCALATION_MS);

		const deadline = new Promise<"deadline">((resolve) => {
			giveUp = setTimeout(() => resolve("deadline"), STOP_VERDICT_MS);
		});

		while (true) {
			// oxlint-disable-next-line no-await-in-loop -- Polling: each scan follows the previous delay.
			const live = await Promise.race([inspector.mayHaveLiveMembers(pid), deadline]);

			if (live === false) return true;

			if (live === "deadline") return inspector.knownStopped(pid);

			// oxlint-disable-next-line no-await-in-loop -- Polling: each wait follows the previous scan.
			await Promise.race([new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS)), deadline]);
		}
	} finally {
		clearTimeout(escalation);
		clearTimeout(giveUp);
	}
}

type ProcessRowsRead = { rows: ProcessRow[]; error?: undefined } | { rows?: undefined; error: string };

export async function readAllProcessRows(readProcessTable: ProcessTableReader = readProcessTableWithPs) {
	try {
		const rows = readProcessRows(await readProcessTable(PS_IDENTITY_ARGS));

		return (rows === undefined ? { error: "(ps printed a row it does not know)" } : { rows }) satisfies ProcessRowsRead;
	} catch (error) {
		return { error: `(ps): ${error instanceof Error ? error.message : String(error)}` } satisfies ProcessRowsRead;
	}
}

export const loadProcessTools: ProcessToolsLoader = async () => ({
	inspector: createProcessGroupInspector(),
	readRows: async () => (await readAllProcessRows()).rows,
});

export function birthState(birth: Birth, rows: ProcessRow[], now: number) {
	const row = rows.find((candidate) => candidate.pid === birth.pid);

	if (row === undefined || isZombieStat(row.stat)) return "gone";

	return startedNear(row, birth.startedAt, now) ? "alive" : "unproven";
}

export function liveMembers(rows: ProcessRow[], pid: number, now: number) {
	return rows.flatMap((row) =>
		row.pgid === pid && !isZombieStat(row.stat)
			? [{ pid: row.pid, startedAt: now - row.elapsedSeconds * MS_PER_SECOND }]
			: [],
	);
}

export async function scanLeftovers(pid: number, tools: ProcessTools) {
	if (!groupExists(pid)) return undefined;
	const rows = await tools.readRows();

	if (rows === undefined) return { kind: "unconfirmed" } satisfies Leftovers | undefined;
	const members = liveMembers(rows, pid, Date.now());

	return (members.length === 0 ? undefined : { kind: "processes", members }) satisfies Leftovers | undefined;
}

// WARNING: the leftovers are read again after the scan: a stop or a forget during it wins.
export async function currentLeftovers(pid: number, job: { leftovers?: Leftovers }, tools: ProcessTools) {
	const recorded = job.leftovers;

	if (recorded === undefined || !groupExists(pid)) return undefined;
	const rows = await tools.readRows();

	if (job.leftovers === undefined) return undefined;

	if (rows === undefined) return "unreadable";
	const now = Date.now();
	const live = liveMembers(rows, pid, now);

	if (live.length === 0) return undefined;

	const holdsRecordedMember =
		recorded.kind === "processes" &&
		recorded.members.some(
			(member) => live.some((row) => row.pid === member.pid) && birthState(member, rows, now) === "alive",
		);

	if (holdsRecordedMember) {
		return { kind: "processes", members: live } satisfies Leftovers | undefined | "unreadable";
	}

	return { kind: "unconfirmed" } satisfies Leftovers | undefined | "unreadable";
}
