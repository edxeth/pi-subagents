import { afterEach } from "node:test";
import { removeTemporaryInbox } from "../../src/messaging/parent-inbox.ts";
import { resetRuntimeSlots } from "./runtime-slots.ts";

afterEach(() => {
	removeTemporaryInbox();
	resetRuntimeSlots("parentInbox", "messageFamily", "messageReceiver", "openQuestion", "runInterrupt");
});
