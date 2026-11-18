import { describe, it } from "node:test";
import { CHILD_QUESTION, CHILD_REPORT, PARENT_ANSWER } from "../support/background-parent-process.ts";
import {
	assertExitAfter,
	exitOf,
	outcomeEntry,
	registerParentLifecycleCases,
	start,
} from "../support/durable-turn-parent.ts";
import { assert } from "../support/index.ts";

// The durable turn in a real `pi -p` parent process: see test/support/durable-turn-parent.ts.
void describe("a real pi -p parent with background children (ticket 15)", () => {
	registerParentLifecycleCases("durable turn", true);

	void it("answers a child's question live during the durable turn; the child goes on and reports", async (t) => {
		const run = start(t, "ask", true);
		const exit = await exitOf(run);
		const entries = run.parentEntries();
		const outcome = outcomeEntry(entries, true);

		const question = entries.findIndex(
			(entry) => entry.customType === "subagent_message" && entry.text.includes(CHILD_QUESTION),
		);

		assert.ok(question >= 0, "the question reached the parent as a message");
		assert.match(entries[question].text, /· question/);

		const answer = entries.findIndex((entry) => entry.role === "toolResult" && entry.toolName === "subagent_message");
		assert.ok(question < answer && answer < entries.indexOf(outcome), "question, answer, then the report");
		assert.match(entries[answer].text, /^Accepted by import-scout/);

		// The child went on after the answer: three model requests (ask, wait, report), the answer in its report.
		const childRequests = run.childRequests();
		assert.equal(childRequests.length, 3);
		assert.match(
			childRequests[2],
			/The answer to your question m-[0-9a-f]{8} arrived/,
			"the wait returned with the answer",
		);
		assert.match(outcome.text, new RegExp(`completed[\\s\\S]*${CHILD_REPORT}`));
		assert.ok(outcome.text.includes(PARENT_ANSWER), "the child's report holds the parent's answer");
		assertExitAfter(run, entries, outcome, exit);
	});
});
