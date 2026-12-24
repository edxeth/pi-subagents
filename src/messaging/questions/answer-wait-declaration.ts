import { childSessionFile, launchedIdleTimeout, requiredRunStart } from "../../launch/child-launch-env.ts";
import {
	clearAnswerWaitSidecar,
	type DeclaredAnswerWait,
	endAnswerWaitSidecar,
	writeAnswerWaitSidecar,
} from "./answer-wait-sidecar.ts";

export interface AnswerWaitDeclaration {
	begin(questionId: string, deadlineAt: number): void;
	end(): void;
}

const NO_DECLARATION: AnswerWaitDeclaration = { begin() {}, end() {} };

export function createAnswerWaitDeclaration(env: NodeJS.ProcessEnv = process.env) {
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
			if (!current) return clearAnswerWaitSidecar(sessionFile);
			endAnswerWaitSidecar(sessionFile, { ...current, endedAt: Date.now() });
			current = undefined;
		},
	} satisfies AnswerWaitDeclaration;
}
