import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { isJsonObject, type JsonValue, parseJson, readJsonString, readPositiveJsonNumber } from "./session-json.ts";

export interface DeclaredAnswerWait {
	questionId: string;
	deadlineAt: number;
	runStartedAt: number;
}

function getAnswerWaitSidecarPath(sessionFile: string) {
	return `${sessionFile}.wait`;
}

export function writeAnswerWaitSidecar(sessionFile: string, wait: DeclaredAnswerWait) {
	writeFileSync(getAnswerWaitSidecarPath(sessionFile), JSON.stringify(wait), "utf8");
}

export function readAnswerWaitSidecar(sessionFile: string) {
	const path = getAnswerWaitSidecarPath(sessionFile);
	let text: string;

	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}

	const wait = parseDeclaredWait(text);

	if (!wait) {
		throw new Error(
			`Reading the declared wait in ${path}: expected JSON with questionId, deadlineAt and runStartedAt, got ${text}`,
		);
	}

	return wait satisfies DeclaredAnswerWait | undefined;
}

function parseDeclaredWait(text: string) {
	let parsed: JsonValue;

	try {
		parsed = parseJson(text);
	} catch {
		return undefined;
	}

	const record = isJsonObject(parsed) ? parsed : undefined;
	const questionId = readJsonString(record?.questionId);
	const deadlineAt = readPositiveJsonNumber(record?.deadlineAt);
	const runStartedAt = readPositiveJsonNumber(record?.runStartedAt);

	if (questionId === undefined || deadlineAt === undefined || runStartedAt === undefined) return undefined;

	return { questionId, deadlineAt, runStartedAt } satisfies DeclaredAnswerWait | undefined;
}

export function clearAnswerWaitSidecar(sessionFile: string) {
	rmSync(getAnswerWaitSidecarPath(sessionFile), { force: true });
}
