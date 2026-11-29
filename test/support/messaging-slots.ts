import { afterEach } from "node:test";
import { resetMessageFamilyForTest } from "../../src/runtime/message-family.ts";
import { resetMessageReceiverForTest } from "../../src/runtime/message-receiver.ts";
import { resetOpenQuestionForTest } from "../../src/runtime/open-question.ts";
import { removeTemporaryInbox, resetParentInboxForTest } from "../../src/runtime/parent-inbox.ts";
import { resetRunInterruptForTest } from "../../src/runtime/run-interrupt.ts";

afterEach(() => {
	removeTemporaryInbox();
	resetParentInboxForTest();
	resetMessageFamilyForTest();
	resetMessageReceiverForTest();
	resetOpenQuestionForTest();
	resetRunInterruptForTest();
});
