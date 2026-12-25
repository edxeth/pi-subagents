import { Type } from "typebox";
import { Value } from "typebox/value";
import { type ProcessGroupInspectorOptions, PS_ARGS, readGroupStats } from "../process/process-group-liveness.ts";
import { readProcessTableWithPs } from "../process/process-table.ts";

export interface ProcessIdentity {
	pid: number;
	pgid: number;
}

const MISSING_PROCESS_SCHEMA = Type.Object({ code: Type.Literal("ESRCH") });

function namesOneProcess(value: number) {
	return Number.isInteger(value) && value > 0;
}

function reportsMissing(probe: () => true) {
	try {
		probe();

		return false;
	} catch (error) {
		return Value.Check(MISSING_PROCESS_SCHEMA, error);
	}
}

export async function isProcessProvenGone(identity: ProcessIdentity, options: ProcessGroupInspectorOptions = {}) {
	const { pid, pgid } = identity;

	if (!namesOneProcess(pid) || !namesOneProcess(pgid)) return false;

	const processProbe = options.processProbe ?? process;

	if (!reportsMissing(() => processProbe.kill(pid, 0))) return false;

	if (!reportsMissing(() => processProbe.kill(-pgid, 0))) return false;

	const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
	let table: string;

	try {
		table = await readProcessTable(PS_ARGS);
	} catch {
		return false;
	}

	const listingMissesPsItself = table.trim() === "";

	if (listingMissesPsItself) return false;

	const members = readGroupStats(table, pgid);

	return members !== undefined && members.length === 0;
}
