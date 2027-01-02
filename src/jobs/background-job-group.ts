import { hasErrorCode } from "../error-code.ts";
import { createProcessGroupInspector, type ProcessGroupInspector } from "../process/process-group-liveness.ts";
import { confirmSignalledGroupStop } from "../process/process-group-stop.ts";
import {
	isZombieStat,
	type ProcessRow,
	type ProcessTableReader,
	PS_IDENTITY_ARGS,
	readProcessRows,
	readProcessTableWithPs,
	startedNear,
} from "../process/process-table.ts";
import { traceSubagentLaunch } from "../trace.ts";
import type { Birth } from "./log/job-log-holders.ts";

export type Leftovers = { kind: "processes"; members: Birth[] } | { kind: "unconfirmed" };

export interface ProcessTools {
	inspector: ProcessGroupInspector;
	readRows: () => Promise<ProcessRow[] | undefined>;
}

export type ProcessToolsLoader = () => Promise<ProcessTools>;

export const JOB_STOP_ESCALATION_MS = 2000;

const JOB_STOP_CONFIRM_MS = 500;

export const STOP_VERDICT_MS = JOB_STOP_ESCALATION_MS + JOB_STOP_CONFIRM_MS;

const MS_PER_SECOND = 1000;

export function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (!hasErrorCode(error, "ESRCH")) throw error;
	}
}

export const { groupExists } = createProcessGroupInspector();

// WARNING: the caller has sent SIGTERM: a refused signal fails the stop that asked for it, before any timer is armed.
export async function stopGroup(pid: number, inspector: ProcessGroupInspector) {
	const seenStopped = await confirmSignalledGroupStop({
		pid,
		inspector,
		send: (signal) => signalGroup(pid, signal),
		escalationMs: JOB_STOP_ESCALATION_MS,
		confirmMs: JOB_STOP_CONFIRM_MS,
	});

	return seenStopped || inspector.knownStopped(pid);
}

type ProcessRowsRead = { rows: ProcessRow[]; error?: undefined } | { rows?: undefined; error: string };

function unreadableRows(error: string) {
	traceSubagentLaunch("background-job.process-table-unreadable", { error });

	const read: ProcessRowsRead = { error };

	return read;
}

// WARNING: most callers take an unreadable table as "unconfirmed" and show no reason, so the reason goes to the trace log here.
export async function readAllProcessRows(readProcessTable: ProcessTableReader = readProcessTableWithPs) {
	try {
		const rows = readProcessRows(await readProcessTable(PS_IDENTITY_ARGS));

		if (rows === undefined) return unreadableRows("(ps printed a row it does not know)");
		const read: ProcessRowsRead = { rows };

		return read;
	} catch (error) {
		return unreadableRows(`(ps): ${error instanceof Error ? error.message : String(error)}`);
	}
}

export const loadProcessTools: ProcessToolsLoader = async () => ({
	inspector: createProcessGroupInspector(),
	readRows: async () => (await readAllProcessRows()).rows,
});

export async function jobProcessTools(load: ProcessToolsLoader) {
	try {
		return await load();
	} catch (error) {
		unreadableRows(`loading process tools: ${error instanceof Error ? error.message : String(error)}`);

		return { inspector: createProcessGroupInspector(), readRows: async () => undefined };
	}
}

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

// WARNING: the leftovers are read again after the scan: a stop or a forget during it wins. A group is the job's while its guard lives in it or, for a job without one, while a recorded member does.
export async function currentLeftovers(
	pid: number,
	job: { leftovers?: Leftovers },
	tools: ProcessTools,
	guardHoldsGroup: () => boolean,
) {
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

	if (holdsRecordedMember || guardHoldsGroup()) {
		return { kind: "processes", members: live } satisfies Leftovers | undefined | "unreadable";
	}

	return { kind: "unconfirmed" } satisfies Leftovers | undefined | "unreadable";
}
