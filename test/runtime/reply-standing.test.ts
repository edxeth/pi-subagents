import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { renderMessageEnvelope } from "../../src/runtime/message-envelope.ts";
import {
	endOpenQuestion,
	forgetOpenQuestion,
	noteShownLetter,
	recordOpenQuestion,
	setWaitingForAnswer,
} from "../../src/runtime/open-question.ts";
import { replyStanding } from "../../src/runtime/reply-standing.ts";
import { takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import { afterEach, assert, describe, it } from "../support/index.ts";
import { letter, receiverHarness, textOf, waitFor } from "../support/message-receiver-harness.ts";
import { agentStartEvent } from "../tools/extension-events.ts";

const QUESTION_ID = "m-0a0b0c0d";

const ANSWER_ID = "m-1a1b1c1d";

const SECOND_ID = "m-2a2b2c2d";

function open() {
	recordOpenQuestion({ id: QUESTION_ID, body: "Which schema?", askedAt: Date.now() });
}

function questionResult(verdict: string) {
	const sessionEntry: SessionEntry = {
		type: "message",
		id: "q1",
		parentId: null,
		timestamp: new Date().toISOString(),
		message: {
			role: "toolResult",
			toolCallId: "ask",
			toolName: "subagent_message",
			content: [{ type: "text", text: "Accepted by parent (idle)." }],
			details: { verdict, messageId: QUESTION_ID, to: "parent", kind: "question" },
			isError: false,
			timestamp: Date.now(),
		},
	};

	return sessionEntry;
}

function shownReply(letterId: string) {
	const sessionEntry: SessionEntry = {
		type: "custom_message",
		id: "r1",
		parentId: null,
		timestamp: new Date().toISOString(),
		customType: "subagent_message",
		content: "Message",
		display: true,
		details: { letterId, kind: "note", relation: "parent", replyTo: QUESTION_ID },
	};

	return sessionEntry;
}

const reply = (id: string) => ({ id, kind: "note", replyTo: QUESTION_ID, from: { name: "root", agent: "" } });

void describe("reply standing (ticket 14)", () => {
	afterEach(() => forgetOpenQuestion());

	void it("the answer to the open question has no marker, and neither has a reply to anything else", () => {
		open();
		assert.equal(replyStanding(reply(ANSWER_ID), "parent", []), undefined);
		assert.equal(replyStanding({ id: ANSWER_ID, replyTo: "m-99999999" }, "parent", []), undefined);
		assert.equal(replyStanding({ id: ANSWER_ID, replyTo: undefined }, "parent", []), undefined);
		assert.equal(replyStanding(reply(ANSWER_ID), "child", [questionResult("accepted")]), undefined);
	});

	void it("a second reply to an answered question is not a new answer; the answer shown again is", () => {
		open();
		noteShownLetter(reply(ANSWER_ID), "parent");

		assert.equal(replyStanding(reply(SECOND_ID), "parent", []), "answered-before");
		assert.equal(replyStanding(reply(ANSWER_ID), "parent", []), undefined, "the answer shown again after an Escape");
	});

	void it("a reply to a question whose run ended unanswered is late", () => {
		open();
		endOpenQuestion();

		assert.equal(replyStanding(reply(ANSWER_ID), "parent", []), "late");
	});

	void it("after a resume the session tells: an asked, unanswered question gets a late reply", () => {
		assert.equal(replyStanding(reply(ANSWER_ID), "parent", [questionResult("accepted")]), "late");
		assert.equal(replyStanding(reply(ANSWER_ID), "parent", [questionResult("needs-input")]), "late");
		assert.equal(replyStanding(reply(ANSWER_ID), "parent", [questionResult("refused")]), undefined, "never sent");

		const answered = [questionResult("accepted"), shownReply(ANSWER_ID)];
		assert.equal(replyStanding(reply(SECOND_ID), "parent", answered), "answered-before");
		assert.equal(replyStanding(reply(ANSWER_ID), "parent", answered), undefined);
	});

	void it("the envelope marks a late reply and a second reply", () => {
		const sent = { ...letter({ body: "Use v2." }), replyTo: QUESTION_ID };
		const late = renderMessageEnvelope(sent, "/repo", { relation: "parent" }, "late");
		const again = renderMessageEnvelope(sent, "/repo", { relation: "parent" }, "answered-before");
		const plain = renderMessageEnvelope(sent, "/repo", { relation: "parent" });

		assert.match(late.split("\n")[1], new RegExp(`^Late reply: your question ${QUESTION_ID} no longer waits for it`));
		assert.match(again.split("\n")[1], new RegExp(`^Your question ${QUESTION_ID} was already answered`));
		assert.equal(plain.split("\n")[1], "");
	});
});

void describe("the child's receiver and its questions (ticket 14)", () => {
	afterEach(() => forgetOpenQuestion());

	void it("the answer an idle child stays open for starts a turn even as a note, and answers the question", async () => {
		const h = receiverHarness();
		h.start();

		try {
			open();
			setWaitingForAnswer(true);
			const answer = letter({ replyTo: QUESTION_ID });
			writeLetter(h.inbox, answer);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the answer");

			assert.deepEqual(h.recorder.sentMessages[0].options, { deliverAs: "steer", triggerTurn: true });
			assert.equal(
				takeReceipt(h.inbox, answer.id)?.detail,
				`waiting for your answer to ${QUESTION_ID}; this reply ends its wait`,
			);
			assert.equal(replyStanding(reply(SECOND_ID), "parent", []), "answered-before", "the answer was noted");
		} finally {
			h.stop();
		}
	});

	void it("with no answer wait, the answer still starts a turn as a note; a note replying to another id does not", async () => {
		const h = receiverHarness();
		h.start();

		try {
			open();
			const other = letter({ replyTo: SECOND_ID });
			writeLetter(h.inbox, other);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the unrelated reply");
			assert.deepEqual(h.recorder.sentMessages[0].options, { triggerTurn: false });
			assert.equal(
				takeReceipt(h.inbox, other.id)?.detail,
				`idle; this note does not answer question ${QUESTION_ID} and starts no turn: reply with reply_to ${QUESTION_ID}, or send a request`,
				"the receipt says the note answers nothing and starts no turn",
			);

			const answer = letter({ replyTo: QUESTION_ID });
			writeLetter(h.inbox, answer);
			await waitFor(() => h.recorder.sentMessages.length === 2, "the answer");

			assert.deepEqual(h.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });
			assert.deepEqual(
				h.recorder.sentMessages[1].message.details,
				{
					letterId: answer.id,
					kind: "note",
					relation: "parent",
					from: { name: "root", agent: "" },
					replyTo: QUESTION_ID,
					deliveredAs: "request",
				},
				"the envelope keeps the sent kind and records the kind it was delivered as",
			);
			assert.equal(takeReceipt(h.inbox, answer.id)?.detail, "idle; this note starts a turn");
			assert.equal(replyStanding(reply(SECOND_ID), "parent", []), "answered-before", "the answer was noted");
		} finally {
			h.stop();
		}
	});

	void it("replays a note answer whose wake was lost as the request it was delivered as, after the answer closed the question (review F9)", async () => {
		const h = receiverHarness();
		h.start();

		try {
			open();
			const answer = letter({ replyTo: QUESTION_ID });
			writeLetter(h.inbox, answer);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the first show");
			assert.deepEqual(h.recorder.sentMessages[0].options, { deliverAs: "steer", triggerTurn: true });

			h.recorder.emit(agentStartEvent(), h.ctx);
			h.recorder.emit({ type: "agent_settled", aborted: false }, h.ctx);
			await waitFor(() => h.recorder.sentMessages.length === 2, "the replay");

			assert.deepEqual(h.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });
			assert.deepEqual(h.recorder.sentMessages[1].message.details, {
				letterId: answer.id,
				kind: "note",
				relation: "parent",
				from: { name: "root", agent: "" },
				replyTo: QUESTION_ID,
				deliveredAs: "request",
			});
		} finally {
			h.stop();
		}
	});

	void it("shows a late reply as an ordinary message marked late", async () => {
		const h = receiverHarness();
		h.start();

		try {
			open();
			endOpenQuestion();
			const late = letter({ replyTo: QUESTION_ID, body: "Use v2." });
			writeLetter(h.inbox, late);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the late reply");

			const [{ message, options }] = h.recorder.sentMessages;
			assert.match(textOf(message.content), /\nLate reply: your question m-0a0b0c0d no longer waits for it/);
			assert.deepEqual(options, { triggerTurn: false }, "a late note does not wake the child");
			assert.equal(takeReceipt(h.inbox, late.id)?.verdict, "accepted");
		} finally {
			h.stop();
		}
	});
});
