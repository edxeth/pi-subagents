import {
	awaitedQuestionId,
	forgetOpenQuestion,
	noteShownLetter,
	onWakeLetter,
	openQuestion,
	recordOpenQuestion,
	setWaitingForAnswer,
	type WakeLetter,
	wakesAnswerWait,
} from "../../src/runtime/open-question.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";

/**
 * Which shown letters wake a member that waits for its answer (ADR 0006,
 * "Questions"; ticket 14; `src/runtime/open-question.ts`): while it waits, a
 * letter that is not a note and is not the answer; the answer settles the
 * question instead, and a note never wakes. Nothing wakes a member that does
 * not wait.
 */

const QUESTION_ID = "m-0a0b0c0d";

const FROM = { name: "root", agent: "" };

function waitingOn(): void {
	recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: Date.now() });
	setWaitingForAnswer(true);
}

void describe("letters that wake a member waiting for its answer", () => {
	afterEach(() => {
		setWaitingForAnswer(false);
		forgetOpenQuestion();
	});

	void it("wakes on a request or a question from any relation, never on a note or the answer, and only while waiting", () => {
		recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: Date.now() });
		assert.equal(wakesAnswerWait({ kind: "request", replyTo: undefined }, "parent"), false, "not waiting");
		assert.equal(awaitedQuestionId(), undefined);

		setWaitingForAnswer(true);
		assert.equal(awaitedQuestionId(), QUESTION_ID);
		assert.equal(wakesAnswerWait({ kind: "request", replyTo: undefined }, "parent"), true);
		assert.equal(wakesAnswerWait({ kind: "request", replyTo: undefined }, "sibling"), true);
		assert.equal(wakesAnswerWait({ kind: "question", replyTo: undefined }, "child"), true);
		assert.equal(wakesAnswerWait({ kind: "note", replyTo: undefined }, "parent"), false, "a note waits");
		assert.equal(
			wakesAnswerWait({ kind: "note", replyTo: QUESTION_ID }, "parent"),
			false,
			"the answer settles instead",
		);
		assert.equal(wakesAnswerWait({ kind: "request", replyTo: QUESTION_ID }, "parent"), false, "also as a request");
		assert.equal(
			wakesAnswerWait({ kind: "request", replyTo: QUESTION_ID }, "sibling"),
			true,
			"a sibling cannot answer",
		);
	});

	void it("a shown wake letter reaches the wake listeners with its sender; the answer settles the question instead", () => {
		waitingOn();
		const wakes: WakeLetter[] = [];
		const stop = onWakeLetter((letter) => wakes.push(letter));

		noteShownLetter({ id: "m-1a1a1a1a", kind: "note", replyTo: undefined, from: FROM }, "parent");
		assert.deepEqual(wakes, [], "a note wakes nobody");

		noteShownLetter(
			{ id: "m-2b2b2b2b", kind: "request", replyTo: undefined, from: { name: "lint", agent: "worker" } },
			"sibling",
		);
		assert.deepEqual(wakes, [{ kind: "request", relation: "sibling", from: { name: "lint", agent: "worker" } }]);
		assert.equal(openQuestion()?.id, QUESTION_ID, "the question stays open");

		noteShownLetter({ id: "m-3c3c3c3c", kind: "note", replyTo: QUESTION_ID, from: FROM }, "parent");
		assert.equal(openQuestion(), undefined, "the answer settles the question");
		assert.equal(wakes.length, 1, "the answer is no wake");

		stop();
		setWaitingForAnswer(true);
		recordOpenQuestion({ id: "m-4d4d4d4d", body: "Next?", askedAt: Date.now() });
		noteShownLetter({ id: "m-5e5e5e5e", kind: "request", replyTo: undefined, from: FROM }, "parent");
		assert.equal(wakes.length, 1, "an unsubscribed listener is not called");
	});
});
