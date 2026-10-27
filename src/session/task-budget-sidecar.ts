import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { type MessageBudgetSpend, readMessageSpend } from "./message-budget-record.ts";
import { isJsonObject, type JsonValue, parseJson, readJsonNumber, readJsonString } from "./session-json.ts";

/** Format version of the task budget file; a reader refuses any other. */
const TASK_BUDGET_VERSION = 1;

/**
 * What a session's runtime has spent of its per-task budgets, kept in
 * `<session file>.task-budget` so that a new process for the same session (a
 * resume without a new task) continues the task instead of starting over. The
 * task identity changes only on new task input: a launch, a resume with a new
 * task, or the human's prompt.
 */
export interface TaskBudget {
	taskId: string;
	/** Observation output this session has received in the task. */
	observationBytes: number;
	/** The message budgets this session has spent as a receiver in the task. */
	messages: MessageBudgetSpend;
	/** Needs-attention alerts this session has received about its children in the task. */
	attentionAlerts: number;
}

export type TaskBudgetRead =
	| { kind: "missing" }
	| { kind: "unreadable"; reason: string }
	| { kind: "ok"; budget: TaskBudget };

export function getTaskBudgetSidecarPath(sessionFile: string): string {
	return `${sessionFile}.task-budget`;
}

/** Write the budget through a temporary file, so a reader sees all of it or nothing. */
export function writeTaskBudgetSidecar(sessionFile: string, budget: TaskBudget): void {
	const path = getTaskBudgetSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporary, JSON.stringify({ version: TASK_BUDGET_VERSION, ...budget }), "utf8");
	renameSync(temporary, path);
}

/** Remove the budget file: a missing file restores as a fresh task, so a reset writes nothing. */
export function removeTaskBudgetSidecar(sessionFile: string): void {
	rmSync(getTaskBudgetSidecarPath(sessionFile), { force: true });
}

/** The session's task budget, or why it cannot be used. Never throws for a missing or malformed file. */
export function readTaskBudgetSidecar(sessionFile: string): TaskBudgetRead {
	let raw: string;

	try {
		raw = readFileSync(getTaskBudgetSidecarPath(sessionFile), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "missing" };

		return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) };
	}

	let parsed: JsonValue;

	try {
		parsed = parseJson(raw);
	} catch (error) {
		return { kind: "unreadable", reason: `not JSON: ${error instanceof Error ? error.message : String(error)}` };
	}

	if (!isJsonObject(parsed)) return { kind: "unreadable", reason: "not a JSON object" };

	if (parsed.version !== TASK_BUDGET_VERSION) {
		return { kind: "unreadable", reason: `unsupported version ${JSON.stringify(parsed.version ?? null)}` };
	}

	const taskId = readJsonString(parsed.taskId);

	if (taskId === undefined) return { kind: "unreadable", reason: "field taskId is missing or not a string" };
	const observationBytes = readJsonNumber(parsed.observationBytes);

	if (observationBytes === undefined || observationBytes < 0) {
		return { kind: "unreadable", reason: "field observationBytes is missing or not a byte count" };
	}

	const messages = readMessageSpend(parsed.messages);

	if ("unreadable" in messages) return { kind: "unreadable", reason: messages.unreadable };

	// A file written before alerts existed has no count: none were sent in its task.
	const attentionAlerts = parsed.attentionAlerts === undefined ? 0 : readJsonNumber(parsed.attentionAlerts);

	if (attentionAlerts === undefined || attentionAlerts < 0) {
		return { kind: "unreadable", reason: "field attentionAlerts is not an alert count" };
	}

	return { kind: "ok", budget: { taskId, observationBytes, messages, attentionAlerts } };
}
