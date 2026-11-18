import type { ProcessGroupInspector, ProcessRow } from "./process-group-liveness.ts";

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

// WARNING: a copy of START_TIME_TOLERANCE_MS in process-group-liveness.ts: a value import would load typebox at startup.
const START_TIME_TOLERANCE_MS = 5000;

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
	const liveness = await import("./process-group-liveness.ts");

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

export function holdsRecordedMember(rows: ProcessRow[], pid: number, members: LeftoverProcess[], now: number) {
	const live = liveMembers(rows, pid, now);

	return members.some((member) =>
		live.some((row) => row.pid === member.pid && Math.abs(row.startedAt - member.startedAt) <= START_TIME_TOLERANCE_MS),
	);
}
