import { type Receipt, takeReceipt, writeLetter } from "../inbox.ts";
import { assert, describe, it } from "../../../test/support/index.ts";
import {
	letter,
	PARENT_INBOX,
	receiverHarness,
	textOf,
	waitFor,
} from "../../../test/support/message-receiver-harness.ts";

async function deliverClaiming(options: { rule?: string; launchedParent: string | null; claimedAgent: string }) {
	const h = receiverHarness({ messageFrom: options.rule, parentAgent: options.launchedParent });
	h.start();

	try {
		const sent = letter({ from: { inbox: PARENT_INBOX, name: "boss", agent: options.claimedAgent, cwd: "/repo" } });
		writeLetter(h.inbox, sent);
		let receipt: Receipt | undefined;
		await waitFor(() => (receipt = takeReceipt(h.inbox, sent.id)) !== undefined, "the receipt");

		return { receipt, shown: h.recorder.sentMessages[0]?.message };
	} finally {
		h.stop();
	}
}

void describe("the parent's identity at intake comes from the launch, not the letter (ADR 0006, Identity)", () => {
	const cases: Array<{
		rule: string;
		launchedParent: string | null;
		claimedAgent: string;
		verdict: Receipt["verdict"];
	}> = [
		{ rule: "parent:reviewer", launchedParent: "worker", claimedAgent: "reviewer", verdict: "dropped" },
		{ rule: "parent:worker", launchedParent: "worker", claimedAgent: "reviewer", verdict: "accepted" },
		{ rule: "root", launchedParent: "worker", claimedAgent: "", verdict: "dropped" },
		{ rule: "-root", launchedParent: "worker", claimedAgent: "", verdict: "accepted" },
		{ rule: "root", launchedParent: "", claimedAgent: "worker", verdict: "accepted" },
		{ rule: "parent:worker", launchedParent: "", claimedAgent: "worker", verdict: "dropped" },
		{ rule: "root", launchedParent: null, claimedAgent: "", verdict: "dropped" },
	];

	for (const { rule, launchedParent, claimedAgent, verdict } of cases) {
		const launched = launchedParent === null ? "no launch-time agent" : JSON.stringify(launchedParent);

		void it(`message-from: ${rule}, launched by ${launched}, letter claims ${JSON.stringify(claimedAgent)}: ${verdict}`, async () => {
			const { receipt } = await deliverClaiming({ rule, launchedParent, claimedAgent });

			assert.equal(receipt?.verdict, verdict);
		});
	}

	void it("shows the parent under the agent its launch named, whatever the letter claims", async () => {
		const subagentParent = await deliverClaiming({ launchedParent: "worker", claimedAgent: "" });
		const topLevelParent = await deliverClaiming({ launchedParent: "", claimedAgent: "reviewer" });

		assert.deepEqual(subagentParent.shown?.details, {
			letterId: subagentParent.receipt?.id,
			kind: "note",
			relation: "parent",
			from: { name: "boss", agent: "worker" },
			replyTo: undefined,
			deliveredAs: "note",
		});
		assert.match(
			textOf(subagentParent.shown?.content ?? ""),
			/^Message m-[0-9a-f]{8} from your parent boss \(worker\) · /,
		);
		assert.deepEqual(topLevelParent.shown?.details, {
			letterId: topLevelParent.receipt?.id,
			kind: "note",
			relation: "parent",
			from: { name: "root", agent: "" },
			replyTo: undefined,
			deliveredAs: "note",
		});
		assert.match(
			textOf(topLevelParent.shown?.content ?? ""),
			/^Message m-[0-9a-f]{8} from your parent root \(top-level session\) · /,
		);
	});
});
