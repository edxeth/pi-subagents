import {
	endAnswerWait,
	forgetOpenQuestion,
	noteQuestionTaken,
	noteQueuedQuestion,
	openQuestion,
	recordOpenQuestion,
} from "../open-question.ts";
import { afterEach, assert, describe, it } from "../../../../test/support/index.ts";

const QUESTION_ID = "m-0a0b0c0d";

void describe("the end of a wait for an answer, kept on the open question", () => {
	afterEach(() => forgetOpenQuestion());

	void it("survives the parent taking a queued question, and the first reason stays (review F16)", () => {
		recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: 1 });
		noteQueuedQuestion(QUESTION_ID, { label: "root", inbox: "/tmp/inbox" }, false);
		endAnswerWait(QUESTION_ID, "escape");
		endAnswerWait(QUESTION_ID, "deadline");
		noteQuestionTaken(QUESTION_ID);

		assert.deepEqual(openQuestion(), { id: QUESTION_ID, body: "Which schema?", askedAt: 1, waitEnded: "escape" });
	});

	void it("leaves another question alone, and a question without the field may still be waited for", () => {
		recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: 1 });
		endAnswerWait("m-ffffffff", "declined");
		noteQuestionTaken(QUESTION_ID);

		assert.equal(openQuestion()?.waitEnded, undefined);
	});
});
