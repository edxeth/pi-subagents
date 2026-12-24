import type { ProcessGroupInspector } from "../process/process-group-liveness.ts";
import { type ProcessRow, START_TIME_TOLERANCE_MS } from "../process/process-identity-rows.ts";

export interface LeftoverProcess {
	pid: number;
	startedAt: number;
}

export type Leftovers = { kind: "processes"; members: LeftoverProcess[] } | { kind: "unconfirmed" };

export interface ProcessTools {
	inspector: ProcessGroupInspector;
	readRows: () => Promise<ProcessRow[] | undefined>;
}

export type ProcessToolsLoader = () => Promise<ProcessTools>;

export const STOP_ESCALATION_MS = 2000;

const STOP_CONFIRMATION_MS = 500;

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
			giveUp = setTimeout(() => resolve("deadline"), STOP_ESCALATION_MS + STOP_CONFIRMATION_MS);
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
	const liveness = await import("../process/process-group-liveness.ts");

	return {
		inspector: liveness.createProcessGroupInspector(),
		readRows: async () => {
			try {
				return liveness.readProcessRows(await liveness.readProcessTableWithPs(liveness.PS_IDENTITY_ARGS));
			} catch {
				return undefined;
			}
		},
	};
};

export function liveMembers(rows: ProcessRow[], pid: number, now: number) {
	return rows.flatMap((row) =>
		row.pgid === pid && !row.stat.startsWith(ZOMBIE_STAT_PREFIX)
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

function holdsRecordedMember(rows: ProcessRow[], pid: number, members: LeftoverProcess[], now: number) {
	const live = liveMembers(rows, pid, now);

	return members.some((member) =>
		live.some((row) => row.pid === member.pid && Math.abs(row.startedAt - member.startedAt) <= START_TIME_TOLERANCE_MS),
	);
}

// WARNING: the leftovers are read again after the scan: a stop or a forget during it wins.
export async function currentLeftovers(
	pid: number | undefined,
	leftovers: () => Leftovers | undefined,
	tools: ProcessTools,
) {
	const recorded = leftovers();

	if (recorded === undefined || pid === undefined) return undefined;

	if (!groupExists(pid)) return undefined;
	const rows = await tools.readRows();

	if (leftovers() === undefined) return undefined;

	if (rows === undefined) return "unreadable";
	const now = Date.now();
	const live = liveMembers(rows, pid, now);

	if (live.length === 0) return undefined;

	if (recorded.kind === "processes" && holdsRecordedMember(rows, pid, recorded.members, now)) {
		return { kind: "processes", members: live } satisfies Leftovers | undefined | "unreadable";
	}

	return { kind: "unconfirmed" } satisfies Leftovers | undefined | "unreadable";
}
