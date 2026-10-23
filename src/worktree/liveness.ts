import { Type } from "typebox";
import { Value } from "typebox/value";
import {
	type ProcessGroupInspectorOptions,
	PS_ARGS,
	readGroupStats,
	readProcessTableWithPs,
} from "../runtime/process-group-liveness.ts";

/**
 * Proof of stop (plan decision 7): the rule that decides whether a child, or
 * the holder of a claim, has stopped. A reused PID can only make it answer
 * "not proven" longer; it can never prove a live process gone. Start times are
 * not compared, because their printed form depends on time zone, locale, and
 * clock changes. No Pi imports: the detached verifier supervisor loads this
 * module (the process-group module it reads `ps` through imports only Node
 * and typebox).
 */

/** The PID and process group a process recorded for itself. */
export interface ProcessIdentity {
	pid: number;
	pgid: number;
}

const MISSING_PROCESS_SCHEMA = Type.Object({ code: Type.Literal("ESRCH") });

/** `process.kill` treats 0 and negative numbers as process groups, so only a positive integer names one process. */
function isProcessNumber(value: number): boolean {
	return Number.isInteger(value) && value > 0;
}

/** True only when the signal-0 probe reports `ESRCH`; success and every other error (such as `EPERM`) mean "may exist". */
function reportsMissing(probe: () => true): boolean {
	try {
		probe();

		return false;
	} catch (error) {
		return Value.Check(MISSING_PROCESS_SCHEMA, error);
	}
}

/**
 * True only when `kill(pid, 0)` reports `ESRCH` and a `ps` listing that
 * ran and could be read shows no member of `pgid`, zombies included.
 * Everything else is not proof: a live PID, a permission error, a failed,
 * empty, or unreadable listing, and an identity without a usable PID or
 * process group. A group the kernel still reports (`kill(-pgid, 0)` does not
 * fail with `ESRCH`) is never proven gone either; that probe can only deny
 * proof, never replace the listing.
 *
 * `options` replace the process probe and the `ps` reader in tests.
 */
export async function isProcessProvenGone(
	identity: ProcessIdentity,
	options: ProcessGroupInspectorOptions = {},
): Promise<boolean> {
	const { pid, pgid } = identity;

	if (!isProcessNumber(pid) || !isProcessNumber(pgid)) return false;

	const processProbe = options.processProbe ?? process;

	if (!reportsMissing(() => processProbe.kill(pid, 0))) return false;

	if (!reportsMissing(() => processProbe.kill(-pgid, 0))) return false;

	const readProcessTable = options.readProcessTable ?? readProcessTableWithPs;
	let table: string;

	try {
		table = await readProcessTable(PS_ARGS);
	} catch {
		// A listing that could not run proves nothing: the answer stays "not proven".
		return false;
	}

	// `ps -A` lists at least itself, so an empty listing is an incomplete one.
	if (table.trim() === "") return false;

	const members = readGroupStats(table, pgid);

	return members !== undefined && members.length === 0;
}
