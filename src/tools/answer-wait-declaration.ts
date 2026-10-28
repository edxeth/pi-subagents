import { clearAnswerWaitSidecar, writeAnswerWaitSidecar } from "../session/answer-wait-sidecar.ts";
import { parseTimeoutSeconds, PI_SUBAGENT_IDLE_TIMEOUT, PI_SUBAGENT_TIMEOUT_STARTED_AT } from "./timeout-reminders.ts";

/**
 * The child's side of the declared wait (`src/session/answer-wait-sidecar.ts`;
 * ADR 0006, "Questions"). While a background child waits in
 * `subagent_wait_answer`, or an interactive auto-exit child holds its pane
 * open for the answer, the parent's idle clock counts the wait as progress up
 * to the reply deadline. The child declares the wait when it begins and
 * withdraws it when it ends, whatever ended it.
 *
 * Only a child with an idle budget declares anything, as only such a child
 * stamps its progress (`child-progress-stamp.ts`): without the budget the
 * parent reads neither. The record names its run through the start instant
 * the parent gave the budget (`PI_SUBAGENT_TIMEOUT_STARTED_AT`, set at launch,
 * resume and wrap-up restart), so a record that a killed run left behind never
 * credits a later run of the same session. The instant is read at the first
 * wait, not at load: a verifier attempt (`src/vf/run/launch.ts`) gets the
 * budget without the instant and never waits, and a throw at load would drop
 * the whole child extension.
 *
 * Typebox-free: it runs in the child extension graph.
 */
export interface AnswerWaitDeclaration {
	/** The wait for the answer to `questionId` began; it ends at `deadlineAt` (epoch ms) at the latest. */
	begin(questionId: string, deadlineAt: number): void;
	/** The wait ended. */
	end(): void;
}

const NO_DECLARATION: AnswerWaitDeclaration = { begin() {}, end() {} };

/** The run's start instant, which the parent sets with every budget it supervises. */
function readRunStartedAt(env: NodeJS.ProcessEnv): number {
	const raw = env[PI_SUBAGENT_TIMEOUT_STARTED_AT]?.trim();
	const startedAt = raw && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;

	if (!Number.isSafeInteger(startedAt) || startedAt <= 0) {
		throw new Error(
			`Declaring waits for the parent's idle clock: ${PI_SUBAGENT_TIMEOUT_STARTED_AT} must be the run's start in epoch ms when ${PI_SUBAGENT_IDLE_TIMEOUT} is set, not ${JSON.stringify(env[PI_SUBAGENT_TIMEOUT_STARTED_AT])}.`,
		);
	}

	return startedAt;
}

export function createAnswerWaitDeclaration(env: NodeJS.ProcessEnv = process.env): AnswerWaitDeclaration {
	const sessionFile = env.PI_SUBAGENT_SESSION;

	if (!sessionFile || parseTimeoutSeconds(env[PI_SUBAGENT_IDLE_TIMEOUT]) === null) return NO_DECLARATION;

	return {
		begin(questionId, deadlineAt) {
			writeAnswerWaitSidecar(sessionFile, { questionId, deadlineAt, runStartedAt: readRunStartedAt(env) });
		},
		end() {
			clearAnswerWaitSidecar(sessionFile);
		},
	};
}
