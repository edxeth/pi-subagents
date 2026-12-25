import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { takeReceipt } from "../../src/messaging/inbox.ts";

const POLL_MS = 20;

export async function pollUntil<Found>(t: TestContext, read: () => Found | false | undefined, what: string) {
	for (;;) {
		const found = read();

		if (found) return found;

		if (t.signal.aborted) throw new Error(`The test ended while it waited for ${what}`);
		// oxlint-disable-next-line no-await-in-loop -- polling: each attempt must follow the previous delay
		await delay(POLL_MS);
	}
}

export function receiptOf(t: TestContext, inbox: string, id: string) {
	return pollUntil(t, () => takeReceipt(inbox, id), `the receipt of ${id}`);
}
