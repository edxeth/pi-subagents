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
	void it("lets a parent's interrupt to its own child past four unread letters, but no other interrupt (plan section 4)", () => {
		const recipient = receiverWithUnread(4);
		const interrupt = { kind: "interrupt", replyTo: undefined };

		assert.equal(inFlightRefusal(recipient, "child", interrupt, SENDER.inbox), undefined);
		assert.match(inFlightRefusal(recipient, "other", interrupt, SENDER.inbox) ?? "", /^Refused: /);
		assert.match(
			inFlightRefusal(recipient, "child", { kind: "note", replyTo: undefined }, SENDER.inbox) ?? "",
			/^Refused: /,
			"ordinary letters keep the limit",
		);
	});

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
