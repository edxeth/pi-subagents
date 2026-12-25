import { appendFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { adoptionManifest } from "../../../../test/support/verified-run-adoption.ts";
import { ADOPTED_REPORT_WINDOW, claimVerifiedRunDelivery } from "../result-delivery.ts";
import { verifiedRunFilePaths, writeVerifiedRunManifest } from "../types.ts";
import { afterEach, assert, createTestDir, describe, it, rmSync } from "../../../../test/support/index.ts";

const dirs: string[] = [];

const POLL_MS = 150;

function sentDelivery() {
	const dir = createTestDir();
	dirs.push(dir);
	const runDir = join(dir, "vf-delivery");
	mkdirSync(runDir);
	const manifest = adoptionManifest("vf-delivery", dir);
	writeVerifiedRunManifest(runDir, manifest);
	const sessionFile = join(dir, "transcript.jsonl");
	const recipient = { sessionId: "session-origin", sessionFile };
	const delivery = claimVerifiedRunDelivery(runDir, manifest, recipient, ADOPTED_REPORT_WINDOW);
	assert.ok(delivery.claimed);

	const persist = () =>
		appendFileSync(sessionFile, `${JSON.stringify({ type: "message", id: delivery.deliveryId })}\n`);

	return { delivery, persist, paths: verifiedRunFilePaths(runDir) };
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
		const { delivery, persist, paths } = sentDelivery();
		persist();

		assert.equal(await delivery.settle(), true);
		assert.equal(existsSync(paths.deliveryReceipt), true);
	});

	void it("confirms once a late write lands, without hanging", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const { delivery, persist } = sentDelivery();
		const outcome = watched(delivery.settle());

		await passPolls(t, 2);
		assert.equal(outcome.confirmed, undefined, "nothing is confirmed before the write");
		persist();
		await passPolls(t, 1);
		assert.equal(outcome.confirmed, true);
	});

	void it("gives up false when the deliveryId never lands", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
		const { delivery, paths } = sentDelivery();
		const outcome = watched(delivery.settle());

		await passPolls(t, 33);
		assert.equal(outcome.confirmed, undefined, "the confirmation still waits before its five-second deadline");
		await passPolls(t, 2);
		assert.equal(outcome.confirmed, false);
		assert.equal(existsSync(paths.deliveryReceipt), false);
		assert.equal(existsSync(paths.deliveryLease), false, "another session can deliver the report");
	});
});
