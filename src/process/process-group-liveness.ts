import { isZombieStat, type ProcessTableReader, readProcessTableWithPs } from "./process-table.ts";

export type ProcessProbe = Pick<NodeJS.Process, "platform" | "kill">;

export interface ProcessGroupInspectorOptions {
	processProbe?: ProcessProbe;
	readProcessTable?: ProcessTableReader;
}

type ExistingGroupState = "zombies-only" | "live" | "unconfirmed";

export interface ProcessGroupInspector {
	groupExists(pid: number): boolean;
	knownStopped(pid: number): boolean;
	mayHaveLiveMembers(pid: number): Promise<boolean>;
}

export const PS_ARGS = ["-A", "-o", "pgid=", "-o", "stat="] as const;

const PS_ROW = /^\s*(\d+)\s+(\S+)\s*$/;

const PS_PLATFORMS: ReadonlySet<NodeJS.Platform> = new Set(["linux", "darwin"]);

const PS_REFRESH_MS = 250;

function hasErrorCode(error: Error, code: string) {
	return "code" in error && error.code === code;
}

export function readGroupStats(table: string, groupId: number) {
	const stats: string[] = [];

	for (const line of table.split("\n")) {
		if (line.trim() === "") continue;
		const row = PS_ROW.exec(line);

		if (!row) return undefined;

		if (Number(row[1]) === groupId) stats.push(row[2]);
	}

	return stats;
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

	const groupExists = (pid: number) => {
		try {
			processProbe.kill(processProbe.platform === "win32" ? pid : -pid, 0);

			return true;
		} catch (error) {
			return !(error instanceof Error && hasErrorCode(error, "ESRCH"));
		}
	};

	const scanGroup = async (pid: number) => {
		if (psMissing || !PS_PLATFORMS.has(processProbe.platform)) return "unconfirmed";

		try {
			const stats = readGroupStats(await readProcessTable(PS_ARGS), pid);

			return stats ? classifyGroupStats(stats) : "unconfirmed";
		} catch (error) {
			if (error instanceof Error && hasErrorCode(error, "ENOENT")) psMissing = true;

			return "unconfirmed";
		}
	};

	const classifyExistingGroup = (pid: number) => {
		if (cached?.pid === pid && (cached.state === "zombies-only" || Date.now() - cached.at < PS_REFRESH_MS)) {
			return Promise.resolve(cached.state);
		}

		if (inFlight?.pid === pid) return inFlight.scan;

		const scan = scanGroup(pid).then((state) => {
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
		async mayHaveLiveMembers(pid) {
			if (!groupExists(pid)) return false;

			return (await classifyExistingGroup(pid)) !== "zombies-only";
		},
	} satisfies ProcessGroupInspector;
}
