import type { AnswerWaitDeclaration } from "../../src/messaging/questions/answer-wait-declaration.ts";
import type { QuestionOutcome } from "../../src/messaging/questions/question-outcome.ts";

function unused(): never {
	throw new Error("This test asks no question; the question outcome must not be used.");
}

export const UNUSED_REPLY_DEADLINE_MS = 600_000;

export const UNUSED_ANSWER_WAIT_DECLARATION: AnswerWaitDeclaration = { begin: unused, end: unused };

export const UNUSED_QUESTION_OUTCOME: QuestionOutcome = {
	askAndEnd: unused,
	recordOpenQuestionAtEnd: unused,
	endAtReplyDeadline: unused,
	endWithoutParent: unused,
	suppressForcedExit: unused,
	rearmForcedExit: unused,
};
