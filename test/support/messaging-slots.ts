import { afterEach } from "node:test";
import { removeTemporaryInbox } from "../../src/runtime/parent-inbox.ts";

afterEach(() => {
	removeTemporaryInbox();
	globalThis.piSubagentsParentInboxV1 = undefined;
	globalThis.piSubagentsMessageFamilyV1 = undefined;
	globalThis.piSubagentsMessageReceiverV1 = undefined;
	globalThis.piSubagentsOpenQuestionV1 = undefined;
});
