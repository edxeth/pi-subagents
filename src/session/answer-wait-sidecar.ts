import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { isJsonObject, type JsonValue, parseJson, readJsonString, readPositiveJsonNumber } from "./session-json.ts";

/**
 * The child's declared wait for its parent's answer (ADR 0006, "Questions").
 *
 * A child that waits for the answer to its question produces no output, so the
 * parent's idle clock would count the whole wait as silence and stop the child
 * as an idle-timeout before its reply deadline. So the child writes this record
 * beside its session while the wait is active, and removes it when the wait
 * ends. The parent reads it beside the progress stamp and counts the wait as
 * progress up to the declared deadline, and no further. The record names the
 * run it belongs to, so a record that a killed run left behind never credits a
 * later run of the same session.
 *
 * Typebox-free: the child extension graph writes it.
 */
export interface DeclaredAnswerWait {
	questionId: string;
	/** Epoch ms when the wait ends at the latest: the reply deadline of the question. */
	deadlineAt: number;
	/** Epoch ms the run started: the parent's `startTime`, `PI_SUBAGENT_TIMEOUT_STARTED_AT` in the child. */
	runStartedAt: number;
}

function getAnswerWaitSidecarPath(sessionFile: string): string {
	return `${sessionFile}.wait`;
}

/** Declare the wait: the record stays until the wait ends. */
export function writeAnswerWaitSidecar(sessionFile: string, wait: DeclaredAnswerWait): void {
	writeFileSync(getAnswerWaitSidecarPath(sessionFile), JSON.stringify(wait), "utf8");
}

/**
 * The declared wait, or undefined while the child declares none. A record that
 * is not a declared wait is an error that names the file: the parent's clock
 * must not credit a wait it cannot read.
 */
export function readAnswerWaitSidecar(sessionFile: string): DeclaredAnswerWait | undefined {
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

	return wait;
}

/** The declared wait `text` holds, or undefined when it is not one. */
function parseDeclaredWait(text: string): DeclaredAnswerWait | undefined {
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

	return { questionId, deadlineAt, runStartedAt };
}

/** Withdraw the declaration: the wait ended. */
export function clearAnswerWaitSidecar(sessionFile: string): void {
	rmSync(getAnswerWaitSidecarPath(sessionFile), { force: true });
}
