import {
	clearAnswerWaitSidecar,
	type DeclaredAnswerWait,
	endAnswerWaitSidecar,
	writeAnswerWaitSidecar,
} from "./answer-wait-sidecar.ts";
import {
	parseTimeoutSeconds,
	PI_SUBAGENT_IDLE_TIMEOUT,
	PI_SUBAGENT_TIMEOUT_STARTED_AT,
} from "../../child/timeout-reminders.ts";

export interface AnswerWaitDeclaration {
	begin(questionId: string, deadlineAt: number): void;
	end(): void;
}

const NO_DECLARATION: AnswerWaitDeclaration = { begin() {}, end() {} };

function readRunStartedAt(env: NodeJS.ProcessEnv) {
	const raw = env[PI_SUBAGENT_TIMEOUT_STARTED_AT]?.trim();
	const startedAt = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;

	if (!Number.isSafeInteger(startedAt) || startedAt <= 0) {
		throw new Error(
			`Declaring waits for the parent's idle clock: ${PI_SUBAGENT_TIMEOUT_STARTED_AT} must be the run's start in epoch ms when ${PI_SUBAGENT_IDLE_TIMEOUT} is set, not ${JSON.stringify(env[PI_SUBAGENT_TIMEOUT_STARTED_AT])}.`,
		);
	}

	return startedAt;
}

export function createAnswerWaitDeclaration(env: NodeJS.ProcessEnv = process.env) {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || parseTimeoutSeconds(env[PI_SUBAGENT_IDLE_TIMEOUT]) === null) return NO_DECLARATION;

	let current: DeclaredAnswerWait | undefined;

	return {
		begin(questionId, deadlineAt) {
			const wait = { questionId, deadlineAt, runStartedAt: readRunStartedAt(env) };
			writeAnswerWaitSidecar(sessionFile, wait);
			current = wait;
		},
		end() {
			if (!current) return clearAnswerWaitSidecar(sessionFile);
			endAnswerWaitSidecar(sessionFile, { ...current, endedAt: Date.now() });
			current = undefined;
		},
	} satisfies AnswerWaitDeclaration;
}
