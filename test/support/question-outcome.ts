import type { QuestionOutcome } from "../../src/tools/question-outcome.ts";

function unused(): never {
	throw new Error("This test asks no question; the question outcome must not be used.");
}

/** The question outcome for a test that loads the child's `subagent_message` tool but asks no question. */
export const UNUSED_QUESTION_OUTCOME: QuestionOutcome = {
	askAndEnd: unused,
	recordOpenQuestionAtEnd: unused,
	suppressForcedExit: unused,
	rearmForcedExit: unused,
};
