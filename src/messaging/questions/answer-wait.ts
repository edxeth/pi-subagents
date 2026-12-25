import { armDeadline } from "../../child-run/timeout/deadline-timer.ts";
import { launchedParentGone } from "../../child/parent-presence.ts";
import { watchParentPresence } from "../../child/parent-presence-watch.ts";
import { replyDeadlineMs } from "../../launch/child-launch-env.ts";
import { createAnswerWaitDeclaration } from "./answer-wait-sidecar.ts";
import {
	type AnswerWaitEnd,
	onQuestionSettled,
	type OpenQuestion,
	setWaitingForAnswer,
	settlementOf,
} from "./open-question.ts";

export type OwnWaitEnd = Extract<AnswerWaitEnd, "answered" | "withdrawn" | "settled" | "deadline" | "parent-gone">;

interface AnswerWaitOptions {
	keepsProcessAlive: boolean;
	onEnd(end: OwnWaitEnd): void;
}

export interface AnswerWaits {
	deadlineMs: number;
	deadlineOf(question: Pick<OpenQuestion, "askedAt">): number;
	// WARNING: the function begin returns closes only the handles; the wait stays declared until end(), so a /reload can begin it again.
	begin(question: { id: string; deadlineAt: number }, options: AnswerWaitOptions): () => void;
	end(): void;
}

export function createAnswerWaits(env: NodeJS.ProcessEnv) {
	const deadlineMs = replyDeadlineMs(env);
	const declaration = createAnswerWaitDeclaration(env);
	const parentGone = launchedParentGone(env);

	return {
		deadlineMs,
		deadlineOf: (question) => question.askedAt + deadlineMs,
		begin({ id, deadlineAt }, options) {
			declaration.begin(id, deadlineAt);
			setWaitingForAnswer(true);
			const timer = armDeadline(deadlineAt, () => options.onEnd("deadline"), options.keepsProcessAlive);
			const presence = watchParentPresence(parentGone, () => options.onEnd("parent-gone"));
			const stopSettled = onQuestionSettled(() => options.onEnd(settlementOf(id)?.as ?? "settled"));

			return () => {
				timer.clear();
				presence.stop();
				stopSettled();
			};
		},
		end() {
			setWaitingForAnswer(false);
			declaration.end();
		},
	} satisfies AnswerWaits;
}
