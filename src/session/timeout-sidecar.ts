import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonObject,
	readPositiveJsonNumber,
} from "./session-json.ts";
import type { SubagentTimeoutBudget, SubagentTimeoutKind } from "../types.ts";

/**
 * Verdict for a child the parent killed on a budget.
 *
 * A killed child cannot record its own outcome, and its Pi process writes an
 * ordinary `done` completion on the way out of the SIGTERM it was sent. That
 * makes the child's own session an unsafe place for this verdict: the two
 * writers would race, and the child's record would sometimes land last.
 *
 * The parent owns the kill, so the parent owns the record. It lives beside the
 * session rather than inside it, and a resume clears it, so a later clean run
 * releases whatever the timeout had blocked.
 */
export interface SubagentTimeoutVerdict {
	kind: SubagentTimeoutKind;
	/** True when the agent's `on-timeout` policy refuses a resume. */
	blocksResume: boolean;
	/**
	 * The budgets this child ran under.
	 *
	 * Recorded because persisted launch metadata is not available for every
	 * session mode — a `session-mode: standalone` child has no seeded session
	 * file at launch, so nothing persists its configuration. Without this, a
	 * resume of a session that already proved it runs away would run unbounded.
	 */
	budget?: SubagentTimeoutBudget;
}

function readTimeoutKind(value: JsonValue | undefined): SubagentTimeoutKind | undefined {
	return value === "timeout" || value === "idle-timeout" ? value : undefined;
}

function getSubagentTimeoutSidecarPath(sessionFile: string): string {
	return `${sessionFile}.timeout`;
}

export function writeSubagentTimeoutSidecar(sessionFile: string, verdict: SubagentTimeoutVerdict): void {
	try {
		writeFileSync(getSubagentTimeoutSidecarPath(sessionFile), JSON.stringify(verdict), "utf8");
	} catch {}
}

/**
 * The budget fields a stored sidecar carries, decoded field-by-field: a
 * malformed one is dropped without discarding the other. Undefined when no
 * field survived, so the verdict keeps its pre-budget shape.
 */
function readSidecarBudget(record: JsonObject): SubagentTimeoutBudget | undefined {
	const budget: SubagentTimeoutBudget = {};
	const rawBudget = readJsonObject(record.budget);
	const timeoutSeconds = readPositiveJsonNumber(rawBudget.timeoutSeconds);
	const idleTimeoutSeconds = readPositiveJsonNumber(rawBudget.idleTimeoutSeconds);

	if (timeoutSeconds !== undefined) budget.timeoutSeconds = timeoutSeconds;

	if (idleTimeoutSeconds !== undefined) budget.idleTimeoutSeconds = idleTimeoutSeconds;

	return timeoutSeconds !== undefined || idleTimeoutSeconds !== undefined ? budget : undefined;
}

/** The verdict skeleton a well-formed sidecar stores; null when the record is unusable. */
function readSidecarVerdictSkeleton(parsed: JsonValue): Pick<SubagentTimeoutVerdict, "kind" | "blocksResume"> | null {
	if (!isJsonObject(parsed)) return null;
	const kind = readTimeoutKind(parsed.kind);

	if (kind === undefined) return null;

	return { kind, blocksResume: parsed.blocksResume === true };
}

/**
 * Read the verdict recorded for a killed child.
 *
 * The `kind` selects the record; a missing or unknown kind means no verdict.
 * `blocksResume` is a block only when it is exactly `true`, so records that
 * predate the flag stay unblocked. Each budget field is decoded on its own: a
 * malformed one is dropped without discarding the verdict or the other budget,
 * because losing the verdict would let a resume guard allow a runaway child.
 */
export function readSubagentTimeoutSidecar(sessionFile: string): SubagentTimeoutVerdict | null {
	const path = getSubagentTimeoutSidecarPath(sessionFile);

	if (!existsSync(path)) return null;

	try {
		const parsed = parseJson(readFileSync(path, "utf8"));
		const skeleton = readSidecarVerdictSkeleton(parsed);

		if (!skeleton) return null;
		const verdict: SubagentTimeoutVerdict = skeleton;
		const budget = readSidecarBudget(readJsonObject(parsed));

		if (budget) verdict.budget = budget;

		return verdict;
	} catch {
		return null;
	}
}

export function clearSubagentTimeoutSidecar(sessionFile: string): void {
	try {
		rmSync(getSubagentTimeoutSidecarPath(sessionFile), { force: true });
	} catch {}
}
