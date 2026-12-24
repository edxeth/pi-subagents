import { awaitInterruptAck, interruptAckText } from "../../src/messaging/interrupt-ack.ts";
import { writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { inboxPathForSession, takeReceipt, writeLetter } from "../../src/messaging/inbox.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import { letter, waitFor } from "../support/message-receiver-harness.ts";
import { childStateFixture } from "../support/observation-sessions.ts";
import { receiverSdkSession } from "../support/receiver-sdk-session.ts";

const STOPPED = { letterId: "m-00000001", at: 1000, stopped: [{ name: "bash", args: "{}", ranMs: 200 }] };

void describe("interrupt outcomes the parent may claim (plan section 4, closure review)", () => {
	void it("does not say the old call still runs merely because no acknowledgement arrived", () => {
		const text = interruptAckText("scout", "m-00000001", { resumed: false, interrupt: STOPPED });

		assert.doesNotMatch(text, /not stopped yet|still running|no new run started/, text);
	});

	void it("says the old call still runs when the child's state shows it running from before the interrupt", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const running = { id: "c1", name: "bash", args: "{}", startedAt: 800 };
		writeChildStateSidecar(sessionFile, childStateFixture({ interrupt: STOPPED, runningTools: [running] }));

		const ack = await awaitInterruptAck(inboxPathForSession(sessionFile), "m-00000001", { timeoutMs: 0 });

		assert.match(interruptAckText("scout", "m-00000001", ack, 5000), /not stopped yet \(bash still running 4\.2s\)/);
	});

	void it("takes the state file's resumedAt as the acknowledgement when the receipt is missing", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		writeChildStateSidecar(sessionFile, childStateFixture({ interrupt: { ...STOPPED, resumedAt: 1500 } }));

		const ack = await awaitInterruptAck(inboxPathForSession(sessionFile), "m-00000001", { timeoutMs: 0 });

		assert.equal(ack.resumed, true);
	});

	void it("lets an identical interrupt reach the run that an interrupt to the idle child woke", async (t) => {
		const h = await receiverSdkSession(t);
		await h.session.prompt("Initial task.");
		h.holdReplies();

		const first = letter({ kind: "interrupt", body: "Stop this call." });
		writeLetter(h.inbox, first);
		await waitFor(() => takeReceipt(h.inbox, first.id) !== undefined, "the first receipt");
		await waitFor(() => h.runs === 2 && h.replies === 2, "the run the first interrupt woke");

		const second = letter({ kind: "interrupt", body: "Stop this call." });
		writeLetter(h.inbox, second);
		let verdict: string | undefined;
		await waitFor(() => (verdict = takeReceipt(h.inbox, second.id)?.verdict) !== undefined, "the second receipt");
		h.releaseReplies();
		await h.session.waitForIdle();

		assert.equal(verdict, "accepted");
	});
});
