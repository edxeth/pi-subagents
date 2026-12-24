import { afterEach } from "node:test";
import { resetMessageFamilyForTest } from "../../src/messaging/message-family.ts";
import { resetMessageReceiverForTest } from "../../src/messaging/message-receiver.ts";
import { resetOpenQuestionForTest } from "../../src/messaging/questions/open-question.ts";
import { removeTemporaryInbox, resetParentInboxForTest } from "../../src/messaging/parent-inbox.ts";
import { resetRunInterruptForTest } from "../../src/messaging/run-interrupt.ts";

afterEach(() => {
	removeTemporaryInbox();
	resetParentInboxForTest();
	resetMessageFamilyForTest();
	resetMessageReceiverForTest();
	resetOpenQuestionForTest();
	resetRunInterruptForTest();
});
