import type { AnswerWaitDeclaration } from "../../src/tools/answer-wait-declaration.ts";
import type { QuestionOutcome } from "../../src/tools/question-outcome.ts";

function unused(): never {
	throw new Error("This test asks no question; the question outcome must not be used.");
}

/** The reply deadline for a test that asks no question: the default of `src/runtime/reply-deadline.ts`. */
export const UNUSED_REPLY_DEADLINE_MS = 600_000;

/** The declared wait for a test that loads the child's `subagent_message` tool but never waits for an answer. */
export const UNUSED_ANSWER_WAIT_DECLARATION: AnswerWaitDeclaration = { begin: unused, end: unused };

/** The question outcome for a test that loads the child's `subagent_message` tool but asks no question. */
export const UNUSED_QUESTION_OUTCOME: QuestionOutcome = {
	askAndEnd: unused,
	recordOpenQuestionAtEnd: unused,
	endAtReplyDeadline: unused,
	endWithoutParent: unused,
	suppressForcedExit: unused,
	rearmForcedExit: unused,
};
