import { appendFileSync } from "node:fs";
import { confirmDeliveryInTranscript } from "../transcript-delivery.ts";
import { afterEach, assert, createTestDir, describe, it, rmSync, sleep } from "../../../test/support/index.ts";

const dirs: string[] = [];

function makeTranscript() {
	const dir = createTestDir();
	dirs.push(dir);

	return `${dir}/transcript.jsonl`;
}

void describe("transcript delivery confirmation", () => {
	afterEach(() => {
		for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
	});

	void it("confirms immediately when the transcript already carries the deliveryId", async () => {
		const sessionFile = makeTranscript();
		appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id: "d-1" })}\n`);

		const confirmed = await confirmDeliveryInTranscript(sessionFile, "d-1");

		assert.equal(confirmed, true);
	});

	void it("confirms once a late write lands, without hanging", async () => {
		const sessionFile = makeTranscript();

		const pending = confirmDeliveryInTranscript(sessionFile, "d-late");

		await sleep(200);
		appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id: "d-late" })}\n`);

		assert.equal(await pending, true);
	});

	void it("gives up false when the deliveryId never lands", { timeout: 10_000 }, async () => {
		const sessionFile = makeTranscript();

		const confirmed = await confirmDeliveryInTranscript(sessionFile, "d-never");

		assert.equal(confirmed, false);
	});
});
