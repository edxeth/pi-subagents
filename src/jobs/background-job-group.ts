import type { ProcessGroupInspector } from "../process/process-group-liveness.ts";
import { type ProcessRow, startedNear } from "../process/process-table.ts";
import type { Birth } from "./log/job-log-holders.ts";

export type Leftovers = { kind: "processes"; members: Birth[] } | { kind: "unconfirmed" };

export interface ProcessTools {
	inspector: ProcessGroupInspector;
	readRows: () => Promise<ProcessRow[] | undefined>;
}

export type ProcessToolsLoader = () => Promise<ProcessTools>;

export const STOP_ESCALATION_MS = 2000;

export const STOP_VERDICT_MS = STOP_ESCALATION_MS + 500;

const GROUP_POLL_MS = 50;

const MS_PER_SECOND = 1000;

const ZOMBIE_STAT_PREFIX = "Z";

export function signalGroup(pid: number, signal: NodeJS.Signals) {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

export function groupExists(pid: number) {
	try {
		process.kill(-pid, 0);

		return true;
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
}

export async function stopGroup(pid: number, inspector: ProcessGroupInspector) {
	let escalation: ReturnType<typeof setTimeout> | undefined;
	let giveUp: ReturnType<typeof setTimeout> | undefined;

	try {
		escalation = setTimeout(() => {
			if (!inspector.knownStopped(pid)) signalGroup(pid, "SIGKILL");
		}, STOP_ESCALATION_MS);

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

export const loadProcessTools: ProcessToolsLoader = async () => {
	const { createProcessGroupInspector } = await import("../process/process-group-liveness.ts");
	const table = await import("../process/process-table.ts");

	return {
		inspector: createProcessGroupInspector(),
		readRows: async () => {
			try {
				return table.readProcessRows(await table.readProcessTableWithPs(table.PS_IDENTITY_ARGS));
			} catch {
				return undefined;
			}
		},
	};
};

function hasEnded(row: ProcessRow) {
	return row.stat.startsWith(ZOMBIE_STAT_PREFIX);
}

export function birthState(birth: Birth, rows: ProcessRow[], now: number) {
	const row = rows.find((candidate) => candidate.pid === birth.pid);

	if (row === undefined || hasEnded(row)) return "gone";

	return startedNear(row, birth.startedAt, now) ? "alive" : "unproven";
}

export function liveMembers(rows: ProcessRow[], pid: number, now: number) {
	return rows.flatMap((row) =>
		row.pgid === pid && !hasEnded(row) ? [{ pid: row.pid, startedAt: now - row.elapsedSeconds * MS_PER_SECOND }] : [],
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
