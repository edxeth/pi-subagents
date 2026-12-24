import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import {
	isJsonObject,
	type JsonValue,
	parseJson,
	readJsonString,
	readPositiveJsonNumber,
} from "../../session/session-json.ts";
import { sessionSidecarPath } from "../../session/session-sidecars.ts";

export interface DeclaredAnswerWait {
	questionId: string;
	deadlineAt: number;
	runStartedAt: number;
}

function getAnswerWaitSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "wait");
}

export interface EndedAnswerWait extends DeclaredAnswerWait {
	endedAt: number;
}

function getEndedAnswerWaitSidecarPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "wait-end");
}

function writeWholeFile(path: string, text: string) {
	const staging = `${path}.${process.pid}.tmp`;
	writeFileSync(staging, text, "utf8");
	renameSync(staging, path);
}

export function writeAnswerWaitSidecar(sessionFile: string, wait: DeclaredAnswerWait) {
	writeWholeFile(getAnswerWaitSidecarPath(sessionFile), JSON.stringify(wait));
}

// WARNING: write the end record before removing the wait, so a parent that looks between the two still sees the hold.
export function endAnswerWaitSidecar(sessionFile: string, wait: EndedAnswerWait) {
	writeWholeFile(getEndedAnswerWaitSidecarPath(sessionFile), JSON.stringify(wait));
	clearAnswerWaitSidecar(sessionFile);
}

export function readEndedAnswerWaitSidecar(sessionFile: string) {
	const path = getEndedAnswerWaitSidecarPath(sessionFile);
	const text = readSidecarText(path);

	if (text === undefined) return undefined;
	const wait = parseDeclaredWait(text);
	const endedAt = wait ? readPositiveJsonNumber(readJsonObjectField(text, "endedAt")) : undefined;

	if (!wait || endedAt === undefined) {
		throw new Error(
			`Reading the ended wait in ${path}: expected JSON with questionId, deadlineAt, runStartedAt and endedAt, got ${text}`,
		);
	}

	return { ...wait, endedAt } satisfies EndedAnswerWait;
}

function readJsonObjectField(text: string, field: string) {
	const parsed = parseJson(text);

	return isJsonObject(parsed) ? parsed[field] : undefined;
}

function readSidecarText(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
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

export function clearEndedAnswerWaitSidecar(sessionFile: string) {
	rmSync(getEndedAnswerWaitSidecarPath(sessionFile), { force: true });
}
