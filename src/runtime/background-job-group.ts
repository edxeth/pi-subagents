import type { ProcessGroupInspector, ProcessRow } from "./process-group-liveness.ts";

/**
 * The process group of a background job (`background-jobs.ts`): the job's
 * shell leads it (`detached: true`), and the job's descendants are in it
 * until one leaves with `setsid`. This module probes, signals and stops the
 * group, and reads what it holds. The inspector and the process table are
 * loaded on first use (`loadProcessTools`): the child extension graph
 * imports the registry at startup and must stay typebox-free.
 *
 * A process group id is a number: the kernel reuses it once the group is
 * gone (and not before: a pid in use as a group id is not handed out again,
 * on Linux and on XNU). So a member recorded with its birth (pid and start
 * time) is what proves, later, that a group with that id is still the job's.
 */

/** A process the command left running in the job's group, with its birth: pid alone is a number the kernel reuses. */
export interface LeftoverProcess {
	pid: number;
	startedAt: number;
}

/**
 * What the job's group held when its shell exited by itself: the live
 * members, or `unconfirmed` when the group existed but `ps` could not tell
 * what it held (then nothing is signaled on its account).
 */
export type Leftovers = { kind: "processes"; members: LeftoverProcess[] } | { kind: "unconfirmed" };

/** The parts of `process-group-liveness.ts` a job uses. */
export interface ProcessTools {
	inspector: ProcessGroupInspector;
	/** The identity rows of every process, or undefined when `ps` could not answer. */
	readRows: () => Promise<ProcessRow[] | undefined>;
}

/** Tests inject a slow, scripted or failing process table. */
export type ProcessToolsLoader = () => Promise<ProcessTools>;

/** SIGKILL follows SIGTERM after this long, as for a background child (`shutdown.ts`). */
export const STOP_ESCALATION_MS = 2000;

/** After the SIGKILL, how long a stop waits for the group to go before it gives up on a job. */
const STOP_CONFIRMATION_MS = 500;

/** How often a stop looks at the group between scans. */
const GROUP_POLL_MS = 50;

const MS_PER_SECOND = 1000;

/** `START_TIME_TOLERANCE_MS` of `process-group-liveness.ts`, repeated here: a value import would load typebox at startup. */
const START_TIME_TOLERANCE_MS = 5000;

const ZOMBIE_STAT_PREFIX = "Z";

/** Signal the job's process group; the group is gone when the signal finds nobody. */
export function signalGroup(pid: number, signal: NodeJS.Signals): void {
	try {
		process.kill(-pid, signal);
	} catch (error) {
		if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
	}
}

/** Kernel probe only: false once no process is left in the group (a zombie still counts). */
export function groupExists(pid: number): boolean {
	try {
		process.kill(-pid, 0);

		return true;
	} catch (error) {
		return !(error instanceof Error && "code" in error && error.code === "ESRCH");
	}
}

/**
 * The stop of a job's process group after its SIGTERM, with the timing of
 * `background-shutdown.ts`: SIGKILL at the escalation unless the group is
 * already known stopped, and a verdict at a fixed deadline of escalation plus
 * confirmation. Both run on timers, never behind a process-table scan, so a
 * `ps` that answers slowly (its own timeout is 2 s) delays neither the force
 * kill nor the verdict. True when the group is gone or holds only zombies;
 * false when a member may still run at the deadline. The timers are
 * referenced, so an awaited stop completes on its own.
 */
export async function stopGroup(pid: number, inspector: ProcessGroupInspector): Promise<boolean> {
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
			// Polling: each scan follows the previous delay.
			// oxlint-disable-next-line no-await-in-loop
			const live = await Promise.race([inspector.mayHaveLiveMembers(pid), deadline]);

			if (live === false) return true;

			if (live === "deadline") return inspector.knownStopped(pid);

			// oxlint-disable-next-line no-await-in-loop
			await Promise.race([new Promise((resolve) => setTimeout(resolve, GROUP_POLL_MS)), deadline]);
		}
	} finally {
		clearTimeout(escalation);
		clearTimeout(giveUp);
	}
}

/** The `ps`-backed tools, loaded on first use. */
export const loadProcessTools: ProcessToolsLoader = async () => {
	const liveness = await import("./process-group-liveness.ts");

	return {
		inspector: liveness.createProcessGroupInspector(),
		readRows: async () => {
			try {
				return liveness.readProcessRows(await liveness.readProcessTableWithPs(liveness.PS_IDENTITY_ARGS));
			} catch {
				// A listing that could not run tells nothing: the answer stays "unconfirmed", as the inspector's does.
				return undefined;
			}
		},
	};
};

/** The live members of the group, with their births, from one listing taken now. */
export function liveMembers(rows: ProcessRow[], pid: number, now: number): LeftoverProcess[] {
	return rows.flatMap((row) =>
		row.pgid === pid && !row.stat.startsWith(ZOMBIE_STAT_PREFIX)
			? [{ pid: row.pid, startedAt: now - row.elapsedSeconds * MS_PER_SECOND }]
			: [],
	);
}

/** What the job's group holds once its shell has exited; undefined when nothing runs there. */
export async function scanLeftovers(pid: number, tools: ProcessTools): Promise<Leftovers | undefined> {
	if (!groupExists(pid)) return undefined;
	const rows = await tools.readRows();

	if (rows === undefined) return { kind: "unconfirmed" };
	const members = liveMembers(rows, pid, Date.now());

	return members.length === 0 ? undefined : { kind: "processes", members };
}

/** Whether one of the recorded members is still in the group: then the group is still the job's. */
export function holdsRecordedMember(rows: ProcessRow[], pid: number, members: LeftoverProcess[], now: number): boolean {
	const live = liveMembers(rows, pid, now);

	return members.some((member) =>
		live.some((row) => row.pid === member.pid && Math.abs(row.startedAt - member.startedAt) <= START_TIME_TOLERANCE_MS),
	);
}
