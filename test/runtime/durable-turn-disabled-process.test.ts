import { describe, it } from "node:test";
import { CHILD_QUESTION } from "../support/background-parent-process.ts";
import {
	assertExitAfter,
	exitOf,
	outcomeEntry,
	registerParentLifecycleCases,
	start,
} from "../support/durable-turn-parent.ts";
import { assert } from "../support/index.ts";

// A real `pi -p` parent with PI_SUBAGENT_DISABLE_DURABLE_TURN=1: see test/support/durable-turn-parent.ts.
void describe("a real pi -p parent with background children, without the durable turn (ticket 15)", () => {
	registerParentLifecycleCases("PI_SUBAGENT_DISABLE_DURABLE_TURN=1", false);

	void it("declines a child's question without the durable turn: the child asks and ends, and the launch returns needs input", async (t) => {
		const run = start(t, "ask", false);
		const exit = await exitOf(run);
		const entries = run.parentEntries();
		const outcome = outcomeEntry(entries, false);

		assert.match(outcome.text, /requested help and exited/);
		assert.ok(outcome.text.includes(CHILD_QUESTION), "the result carries the question");
		assert.equal(
			entries.filter((entry) => entry.customType === "subagent_message").length,
			0,
			"the question was not sent as a message",
		);
		assert.equal(run.childRequests().length, 1, "the child's run ended with its question");
		assertExitAfter(run, entries, outcome, exit);
	});
});
