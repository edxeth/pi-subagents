import { hasErrorCode } from "../error-code.ts";
import { isProvenGone } from "./pid-liveness.ts";
import {
	isZombieStat,
	parseTableRows,
	type ProcessTableReader,
	PS_IDENTITY_ARGS,
	readProcessRows,
	readProcessTableWithPs,
} from "./process-table.ts";

export type ProcessProbe = Pick<NodeJS.Process, "platform" | "kill">;

export interface ProcessGroupInspectorOptions {
	processProbe?: ProcessProbe;
	readProcessTable?: ProcessTableReader;
}

type ExistingGroupState = "zombies-only" | "live" | "unconfirmed";

export interface ProcessGroupInspector {
	groupExists(pid: number): boolean;
	knownStopped(pid: number): boolean;
	// WARNING: `guardPid` is a member that only watches the group and does not count; the caller names the same one in every call for a group.
	mayHaveLiveMembers(pid: number, guardPid?: number): Promise<boolean>;
}

export const PS_ARGS = ["-A", "-o", "pgid=", "-o", "stat="] as const;

const PS_ROW = /^\s*(\d+)\s+(\S+)\s*$/;

const PS_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["linux", "darwin"]);

const PS_REFRESH_MS = 250;

function parseGroupRow(line: string) {
	const row = PS_ROW.exec(line);

	return row ? { pgid: Number(row[1]), stat: row[2] } : undefined;
}

export function readGroupStats(table: string, groupId: number) {
	return parseTableRows(table, parseGroupRow)?.flatMap((row) => (row.pgid === groupId ? [row.stat] : []));
}

function classifyGroupStats(stats: readonly string[]) {
	if (stats.length === 0) return "unconfirmed";

	return stats.every(isZombieStat) ? "zombies-only" : "live";
}

export function createProcessGroupInspector(options: ProcessGroupInspectorOptions = {}) {
	const processProbe = options.processProbe ?? process;
	const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
	let psMissing = false;
	let cached: { pid: number; at: number; state: ExistingGroupState } | undefined;
	let inFlight: { pid: number; scan: Promise<ExistingGroupState> } | undefined;

	const groupExists = (pid: number) => !isProvenGone(processProbe.platform === "win32" ? pid : -pid, processProbe);

	const readStats = async (pid: number, guardPid: number | undefined) => {
		if (guardPid === undefined) return readGroupStats(await readProcessTable(PS_ARGS), pid);
		const members = readProcessRows(await readProcessTable(PS_IDENTITY_ARGS))?.filter((row) => row.pgid === pid);

		// WARNING: a guard alone counts as a stopped group, as zombies alone do.
		return members?.map((row) => (row.pid === guardPid ? "Z" : row.stat));
	};

	const scanGroup = async (pid: number, guardPid: number | undefined) => {
		if (psMissing || !PS_PLATFORMS.has(processProbe.platform)) return "unconfirmed";

		try {
			const stats = await readStats(pid, guardPid);

			return stats ? classifyGroupStats(stats) : "unconfirmed";
		} catch (error) {
			if (hasErrorCode(error, "ENOENT")) psMissing = true;

			return "unconfirmed";
		}
	};

	const classifyExistingGroup = (pid: number, guardPid: number | undefined) => {
		if (cached?.pid === pid && (cached.state === "zombies-only" || Date.now() - cached.at < PS_REFRESH_MS)) {
			return Promise.resolve(cached.state);
		}

		if (inFlight?.pid === pid) return inFlight.scan;

		const scan = scanGroup(pid, guardPid).then((state) => {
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
		async mayHaveLiveMembers(pid, guardPid?: number) {
			if (!groupExists(pid)) return false;

			return (await classifyExistingGroup(pid, guardPid)) !== "zombies-only";
		},
	} satisfies ProcessGroupInspector;
}
