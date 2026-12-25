import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { childSessionFile, launchedIdleTimeout, requiredRunStart } from "../../launch-contract/child-launch-env.ts";
import {
	isJsonObject,
	type JsonObject,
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

interface EndedAnswerWait extends DeclaredAnswerWait {
	endedAt: number;
}

interface AnswerWaitDeclaration {
	begin(questionId: string, deadlineAt: number): void;
	end(): void;
}

const NO_DECLARATION: AnswerWaitDeclaration = { begin() {}, end() {} };

export function createAnswerWaitDeclaration(env: NodeJS.ProcessEnv) {
	const sessionFile = childSessionFile(env);

	if (!sessionFile || launchedIdleTimeout(env) === null) return NO_DECLARATION;

	let current: DeclaredAnswerWait | undefined;

	return {
		begin(questionId, deadlineAt) {
			const wait = {
				questionId,
				deadlineAt,
				runStartedAt: requiredRunStart("Declaring waits for the parent's idle clock", env),
			};

			writeAnswerWaitSidecar(sessionFile, wait);
			current = wait;
		},
		end() {
			// WARNING: write the end record before removing the wait, so a parent that looks between the two still sees the hold.
			if (current) {
				const ended: EndedAnswerWait = { ...current, endedAt: Date.now() };
				writeWholeFile(endedAnswerWaitPath(sessionFile), JSON.stringify(ended));
			}

			clearAnswerWaitSidecar(sessionFile);
			current = undefined;
		},
	} satisfies AnswerWaitDeclaration;
}

function answerWaitPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "wait");
}

function endedAnswerWaitPath(sessionFile: string) {
	return sessionSidecarPath(sessionFile, "wait-end");
}

function writeWholeFile(path: string, text: string) {
	const staging = `${path}.${process.pid}.tmp`;
	writeFileSync(staging, text, "utf8");
	renameSync(staging, path);
}

export function writeAnswerWaitSidecar(sessionFile: string, wait: DeclaredAnswerWait) {
	writeWholeFile(answerWaitPath(sessionFile), JSON.stringify(wait));
}

export function readAnswerWaitSidecar(sessionFile: string) {
	const path = answerWaitPath(sessionFile);
	const text = readSidecarText(path);

	if (text === undefined) return undefined;
	const wait = declaredWait(parseFields(text));

	if (!wait) {
		throw new Error(
			`Reading the declared wait in ${path}: expected JSON with questionId, deadlineAt and runStartedAt, got ${text}`,
		);
	}

	return wait;
}

export function readEndedAnswerWaitSidecar(sessionFile: string) {
	const path = endedAnswerWaitPath(sessionFile);
	const text = readSidecarText(path);

	if (text === undefined) return undefined;
	const fields = parseFields(text);
	const wait = declaredWait(fields);
	const endedAt = readPositiveJsonNumber(fields.endedAt);

	if (!wait || endedAt === undefined) {
		throw new Error(
			`Reading the ended wait in ${path}: expected JSON with questionId, deadlineAt, runStartedAt and endedAt, got ${text}`,
		);
	}

	return { ...wait, endedAt } satisfies EndedAnswerWait;
}

function readSidecarText(path: string) {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;

		throw error;
	}
}

function parseFields(text: string) {
	const none: JsonObject = {};

	try {
		const parsed = parseJson(text);

		return isJsonObject(parsed) ? parsed : none;
	} catch {
		return none;
	}
}

function declaredWait(fields: JsonObject) {
	const questionId = readJsonString(fields.questionId);
	const deadlineAt = readPositiveJsonNumber(fields.deadlineAt);
	const runStartedAt = readPositiveJsonNumber(fields.runStartedAt);

	if (questionId === undefined || deadlineAt === undefined || runStartedAt === undefined) return undefined;

	return { questionId, deadlineAt, runStartedAt } satisfies DeclaredAnswerWait;
}

export function clearAnswerWaitSidecar(sessionFile: string) {
	rmSync(answerWaitPath(sessionFile), { force: true });
}

export function clearEndedAnswerWaitSidecar(sessionFile: string) {
	rmSync(endedAnswerWaitPath(sessionFile), { force: true });
}
