import { existsSync, rmSync } from "node:fs";
import { SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON, SUBAGENT_CONTEXT_PRESSURE_REASON } from "./completion-reason.ts";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonNumber,
	readJsonObject,
	readJsonString,
} from "./session-json.ts";
import { readSidecar, replaceSidecar, sessionSidecarPath } from "./session-sidecars.ts";

const COMPLETION_REASONS = [SUBAGENT_CONTEXT_PRESSURE_REASON, SUBAGENT_CONTEXT_PRESSURE_FAILURE_REASON] as const;

export interface SubagentExitSignal {
	reason: "done" | "ping" | "error";
	exitCode: number;
	outputTokens?: number;
	contextTokens?: number;
	contextWindow?: number;
	completionReason?: (typeof COMPLETION_REASONS)[number];
	ping?: { name: string; message: string };
	errorMessage?: string;
}

export function getSubagentExitSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "exit");
}

export function hasSubagentExitSidecar(sessionFile: string) {
	return existsSync(getSubagentExitSidecarPath(sessionFile));
}

export function clearSubagentExitSidecar(sessionFile: string) {
	rmSync(getSubagentExitSidecarPath(sessionFile), { force: true });
}

function readExitRecord(sessionFile: string) {
	try {
		return parseJson(readSidecar(getSubagentExitSidecarPath(sessionFile)) ?? "null") satisfies JsonValue;
	} catch {
		// WARNING: an exit record another version left torn or unreadable is no outcome; the process exit still gives one.
		return null;
	}
}

export function writeSubagentExitSidecar(sessionFile: string, payload: JsonObject, opts?: { supersede?: boolean }) {
	if (hasSubagentExitSidecar(sessionFile)) {
		if (!opts?.supersede) return false;
		const existing = readExitRecord(sessionFile);

		if (existing !== null && (!isJsonObject(existing) || existing.type !== "error")) return false;
	}

	replaceSidecar(getSubagentExitSidecarPath(sessionFile), JSON.stringify(payload));

	return true;
}

function decodeOutcome(data: JsonObject) {
	if (data.type === "ping") {
		return {
			reason: "ping",
			exitCode: 0,
			ping: { name: readJsonString(data.name) ?? "subagent", message: readJsonString(data.message) ?? "" },
		} satisfies SubagentExitSignal;
	}

	if (data.type === "error") {
		const reported = readJsonString(data.errorMessage);

		return {
			reason: "error",
			exitCode: 1,
			errorMessage: reported?.trim() ? reported : "Subagent exited with stopReason=error (no errorMessage in sidecar).",
		} satisfies SubagentExitSignal;
	}

	return { reason: "done", exitCode: 0 } satisfies SubagentExitSignal;
}

function decodeExitRecord(data: JsonObject) {
	const signal: SubagentExitSignal = decodeOutcome(data);
	const outputTokens = readJsonNumber(data.outputTokens);
	const contextTokens = readJsonNumber(data.contextTokens);
	const contextWindow = readJsonNumber(data.contextWindow);

	if (outputTokens !== undefined) signal.outputTokens = outputTokens;

	if (contextTokens !== undefined && contextWindow !== undefined) {
		signal.contextTokens = contextTokens;
		signal.contextWindow = contextWindow;
	}

	const completionReason = COMPLETION_REASONS.find((reason) => reason === data.completionReason);

	if (completionReason !== undefined) signal.completionReason = completionReason;

	return signal;
}

export function readSubagentExitSignal(sessionFile: string) {
	const record = readExitRecord(sessionFile);

	if (!isJsonObject(record) && !Array.isArray(record)) return null;

	return decodeExitRecord(readJsonObject(record));
}

// WARNING: never throws: exit listeners call this, and a throw there crashes the parent. The verdict counts even when its record stays.
function discardConsumedExitRecord(sessionFile: string) {
	try {
		clearSubagentExitSidecar(sessionFile);
	} catch (error) {
		console.error(
			`[pi-subagents] removing the consumed exit record ${getSubagentExitSidecarPath(sessionFile)} failed: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function consumeSubagentExitSignal(sessionFile: string) {
	const exitSignal = readSubagentExitSignal(sessionFile);

	if (exitSignal) discardConsumedExitRecord(sessionFile);

	return exitSignal;
}
