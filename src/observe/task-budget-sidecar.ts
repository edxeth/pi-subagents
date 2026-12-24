import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isJsonObject, type JsonValue, parseJson, readJsonNumber, readJsonString } from "../session/session-json.ts";
import { sessionSidecarPath } from "../session/session-sidecars.ts";

const TASK_BUDGET_VERSION = 1;

export interface TaskBudget {
	taskId: string;
	attentionAlerts: number;
	idleAlerts: number;
}

type TaskBudgetRead = { kind: "missing" } | { kind: "unreadable"; reason: string } | { kind: "ok"; budget: TaskBudget };

export function getTaskBudgetSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "task-budget");
}

export function writeTaskBudgetSidecar(sessionFile: string, budget: TaskBudget) {
	const path = getTaskBudgetSidecarPath(sessionFile);
	const temporary = `${path}.${process.pid}.tmp`;

	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(temporary, JSON.stringify({ version: TASK_BUDGET_VERSION, ...budget }), "utf8");
	renameSync(temporary, path);
}

export function removeTaskBudgetSidecar(sessionFile: string) {
	rmSync(getTaskBudgetSidecarPath(sessionFile), { force: true });
}

export function readTaskBudgetSidecar(sessionFile: string) {
	let raw: string;

	try {
		raw = readFileSync(getTaskBudgetSidecarPath(sessionFile), "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT")
			return { kind: "missing" } satisfies TaskBudgetRead;

		return {
			kind: "unreadable",
			reason: error instanceof Error ? error.message : String(error),
		} satisfies TaskBudgetRead;
	}

	let parsed: JsonValue;

	try {
		parsed = parseJson(raw);
	} catch (error) {
		return {
			kind: "unreadable",
			reason: `not JSON: ${error instanceof Error ? error.message : String(error)}`,
		} satisfies TaskBudgetRead;
	}

	if (!isJsonObject(parsed)) return { kind: "unreadable", reason: "not a JSON object" } satisfies TaskBudgetRead;

	if (parsed.version !== TASK_BUDGET_VERSION) {
		return {
			kind: "unreadable",
			reason: `unsupported version ${JSON.stringify(parsed.version ?? null)}`,
		} satisfies TaskBudgetRead;
	}

	const taskId = readJsonString(parsed.taskId);

	if (taskId === undefined)
		return { kind: "unreadable", reason: "field taskId is missing or not a string" } satisfies TaskBudgetRead;
	const attentionAlerts = parsed.attentionAlerts === undefined ? 0 : readJsonNumber(parsed.attentionAlerts);

	if (attentionAlerts === undefined || attentionAlerts < 0) {
		return { kind: "unreadable", reason: "field attentionAlerts is not an alert count" } satisfies TaskBudgetRead;
	}

	const idleAlerts = parsed.idleAlerts === undefined ? 0 : readJsonNumber(parsed.idleAlerts);

	if (idleAlerts === undefined || idleAlerts < 0) {
		return { kind: "unreadable", reason: "field idleAlerts is not an alert count" } satisfies TaskBudgetRead;
	}

	return { kind: "ok", budget: { taskId, attentionAlerts, idleAlerts } } satisfies TaskBudgetRead;
}
