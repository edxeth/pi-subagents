import type { AnswerWaits } from "../../src/messaging/questions/answer-wait.ts";
import type { QuestionOutcome } from "../../src/messaging/questions/question-outcome.ts";

function unused(): never {
	throw new Error("This test asks no question; the question outcome must not be used.");
}

export const UNUSED_ANSWER_WAITS: AnswerWaits = {
	deadlineMs: 600_000,
	parentGone: unused,
	deadlineOf: unused,
	begin: unused,
	end: unused,
};

export const UNUSED_QUESTION_OUTCOME: QuestionOutcome = {
	askAndEnd: unused,
	recordOpenQuestionAtEnd: unused,
	endAtReplyDeadline: unused,
	endWithoutParent: unused,
	suppressForcedExit: unused,
	rearmForcedExit: unused,
};
