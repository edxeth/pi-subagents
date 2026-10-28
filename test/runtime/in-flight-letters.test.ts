import { join } from "node:path";
import { inFlightRefusal } from "../../src/runtime/in-flight-letters.ts";
import { noteChildQuestionShown } from "../../src/runtime/unanswered-child-questions.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listPendingLetters,
	writeLetter,
} from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

/**
 * The sender's in-flight limit (ADR 0006, "Flow control"): at most 4 unread
 * letters from one sender at one receiver, unread meaning pending or claimed
 * but not yet recorded by the receiver's transcript. Never for a question or
 * for a reply to the recipient's open question.
 */

const SENDER = { inbox: "/s/scout.jsonl.inbox", name: "scout", agent: "worker", cwd: "/repo" };

function receiverWithUnread(count: number) {
	const inbox = inboxPathForSession(join(createTestDir(), "parent.jsonl"));

	for (let index = 0; index < count; index += 1) {
		writeLetter(inbox, {
			id: createLetterId(),
			kind: "note",
			body: `note ${index}`,
			replyTo: undefined,
			sentAt: Date.now() + index,
			from: SENDER,
		});
	}

	return { label: "parent", inbox };
}

void describe("the sender's in-flight limit (ADR 0006, Flow control)", () => {
	void it("refuses a fifth note or request; a letter the receiver claimed but has not recorded still counts", () => {
		const recipient = receiverWithUnread(4);
		claimLetter(recipient.inbox, listPendingLetters(recipient.inbox)[0]);

		for (const kind of ["note", "request"]) {
			assert.match(
				inFlightRefusal(recipient, "child", { kind, replyTo: undefined }, SENDER.inbox) ?? "",
				/^Refused: parent has not read your last 4 messages/,
			);
		}

		assert.equal(
			inFlightRefusal(receiverWithUnread(3), "child", { kind: "note", replyTo: undefined }, SENDER.inbox),
			undefined,
		);
	});

	void it("never refuses a question: a child with 4 unread notes can still ask its parent", () => {
		const recipient = receiverWithUnread(4);

		assert.equal(
			inFlightRefusal(recipient, "parent", { kind: "question", replyTo: undefined }, SENDER.inbox),
			undefined,
		);
		assert.match(
			inFlightRefusal(recipient, "parent", { kind: "note", replyTo: undefined }, SENDER.inbox) ?? "",
			/If your parent must act before you can go on, ask a question \(kind question\)/,
		);
	});

	void it("never refuses the reply to the recipient's open question", () => {
		const recipient = receiverWithUnread(4);
		const question = createLetterId();
		noteChildQuestionShown({ id: question, kind: "question", from: { inbox: recipient.inbox } }, "child");

		assert.equal(inFlightRefusal(recipient, "child", { kind: "note", replyTo: question }, SENDER.inbox), undefined);
		assert.ok(
			inFlightRefusal(recipient, "child", { kind: "note", replyTo: createLetterId() }, SENDER.inbox),
			"another reply_to counts",
		);
	});
});
