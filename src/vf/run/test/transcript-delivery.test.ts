import { appendFileSync } from "node:fs";
import type { TestContext } from "node:test";
import { confirmDeliveryInTranscript } from "../transcript-delivery.ts";
import { afterEach, assert, createTestDir, describe, it, rmSync } from "../../../../test/support/index.ts";

const dirs: string[] = [];

const POLL_MS = 150;

function makeTranscript() {
	const dir = createTestDir();
	dirs.push(dir);

	return `${dir}/transcript.jsonl`;
}

interface ConfirmationOutcome {
	confirmed?: boolean;
}

function watched(pending: Promise<boolean>) {
	const outcome: ConfirmationOutcome = {};

	void pending.then((confirmed) => {
		outcome.confirmed = confirmed;

		return confirmed;
	});

	return outcome;
}

async function passPolls(t: TestContext, polls: number) {
	if (polls === 0) return;
	t.mock.timers.tick(POLL_MS);
	await new Promise((resolve) => setImmediate(resolve));

	return passPolls(t, polls - 1);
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

	void it("confirms once a late write lands, without hanging", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const sessionFile = makeTranscript();
		const outcome = watched(confirmDeliveryInTranscript(sessionFile, "d-late"));

		await passPolls(t, 2);
		assert.equal(outcome.confirmed, undefined, "nothing is confirmed before the write");
		appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id: "d-late" })}\n`);
		await passPolls(t, 1);
		assert.equal(outcome.confirmed, true);
	});

	void it("gives up false when the deliveryId never lands", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const sessionFile = makeTranscript();
		const outcome = watched(confirmDeliveryInTranscript(sessionFile, "d-never"));

		await passPolls(t, 33);
		assert.equal(outcome.confirmed, undefined, "the confirmation still waits before its five-second deadline");
		await passPolls(t, 2);
		assert.equal(outcome.confirmed, false);
	});
});
