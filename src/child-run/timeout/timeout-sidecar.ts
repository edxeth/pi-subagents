import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import {
	isJsonObject,
	type JsonObject,
	type JsonValue,
	parseJson,
	readJsonObject,
	readPositiveJsonNumber,
} from "../../session/session-json.ts";
import { traceSubagentLaunch } from "../../launch/process/trace.ts";
import type { RunningSubagent, SubagentTimeoutBudget, SubagentTimeoutKind } from "../../types.ts";
import { sessionSidecarPath } from "../../session/session-sidecars.ts";

export interface SubagentTimeoutVerdict {
	kind: SubagentTimeoutKind;
	blocksResume: boolean;
	budget?: SubagentTimeoutBudget;
}

function readTimeoutKind(value: JsonValue | undefined) {
	return (value === "timeout" || value === "idle-timeout" ? value : undefined) satisfies
		| SubagentTimeoutKind
		| undefined;
}

function getSubagentTimeoutSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "timeout");
}

function traceFailure(operation: string, sessionFile: string, errorMessage: string) {
	traceSubagentLaunch("timeout.sidecar.failed", {
		operation,
		sessionFile,
		errorMessage,
	});
}

// WARNING: never throws: the watch writes the verdict while it builds the child's result, which must still be delivered.
export function writeSubagentTimeoutSidecar(sessionFile: string, verdict: SubagentTimeoutVerdict) {
	try {
		writeFileSync(getSubagentTimeoutSidecarPath(sessionFile), JSON.stringify(verdict), "utf8");
	} catch (error) {
		traceFailure("write", sessionFile, error instanceof Error ? error.message : String(error));
	}
}

export function recordTimeoutVerdict(running: RunningSubagent, kind: SubagentTimeoutKind) {
	const verdict: SubagentTimeoutVerdict = { kind, blocksResume: running.timeoutBlocksResume === true };

	if (running.timeoutBudget) verdict.budget = running.timeoutBudget;
	writeSubagentTimeoutSidecar(running.sessionFile, verdict);
}

function readSidecarBudget(record: JsonObject) {
	const budget: SubagentTimeoutBudget = {};
	const rawBudget = readJsonObject(record.budget);
	const timeoutSeconds = readPositiveJsonNumber(rawBudget.timeoutSeconds);
	const idleTimeoutSeconds = readPositiveJsonNumber(rawBudget.idleTimeoutSeconds);

	if (timeoutSeconds !== undefined) budget.timeoutSeconds = timeoutSeconds;

	if (idleTimeoutSeconds !== undefined) budget.idleTimeoutSeconds = idleTimeoutSeconds;

	return (timeoutSeconds !== undefined || idleTimeoutSeconds !== undefined ? budget : undefined) satisfies
		| SubagentTimeoutBudget
		| undefined;
}

function readSidecarVerdictSkeleton(parsed: JsonValue) {
	if (!isJsonObject(parsed)) return null;
	const kind = readTimeoutKind(parsed.kind);

	if (kind === undefined) return null;

	return { kind, blocksResume: parsed.blocksResume === true } satisfies Pick<
		SubagentTimeoutVerdict,
		"kind" | "blocksResume"
	> | null;
}

export function readSubagentTimeoutSidecar(sessionFile: string) {
	const path = getSubagentTimeoutSidecarPath(sessionFile);

	if (!existsSync(path)) return null;

	try {
		const parsed = parseJson(readFileSync(path, "utf8"));
		const skeleton = readSidecarVerdictSkeleton(parsed);

		if (!skeleton) return null;
		const verdict: SubagentTimeoutVerdict = skeleton;
		const budget = readSidecarBudget(readJsonObject(parsed));

		if (budget) verdict.budget = budget;

		return verdict satisfies SubagentTimeoutVerdict | null;
	} catch (error) {
		traceFailure("read", sessionFile, error instanceof Error ? error.message : String(error));

		return null;
	}
}

export function clearSubagentTimeoutSidecar(sessionFile: string) {
	try {
		rmSync(getSubagentTimeoutSidecarPath(sessionFile), { force: true });
	} catch (error) {
		traceFailure("clear", sessionFile, error instanceof Error ? error.message : String(error));
	}
}
