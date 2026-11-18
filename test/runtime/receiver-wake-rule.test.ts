import { wouldWake } from "../../src/runtime/receiver-wake-rule.ts";
import type { EnvelopeRelation } from "../../src/runtime/tree-view.ts";
import { assert, describe, it } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";

const RELATIONS: EnvelopeRelation[] = ["parent", "child", "descendant", "sibling", "other"];

const tui = extensionContext({ mode: "tui" });

/**
 * ADR 0006, "Delivery by receiver state": a request or a question wakes an idle interactive receiver, and so does a
 * note from the receiver's own child (its parent waits for it). A note from anyone else is read at the next turn.
 */
void describe("when a shown letter starts a turn", () => {
	void it("wakes an idle interactive receiver for a request, a question, and a note from its own child only", () => {
		for (const relation of RELATIONS) {
			assert.equal(wouldWake("request", relation, "live", "idle", tui, false), true, `request from ${relation}`);
			assert.equal(wouldWake("question", relation, "live", "idle", tui, false), true, `question from ${relation}`);
			assert.equal(
				wouldWake("note", relation, "live", "idle", tui, false),
				relation === "child",
				`note from ${relation}`,
			);
		}
	});

	void it("never wakes for a child's note while busy, stopped, at session start, at the cutoff, or in a one-shot mode", () => {
		assert.equal(wouldWake("note", "child", "live", "running", tui, false), false, "running");
		assert.equal(wouldWake("note", "child", "live", "held", tui, false), false, "held");
		assert.equal(wouldWake("note", "child", "live", "idle", tui, true), false, "stopped by Escape");
		assert.equal(wouldWake("note", "child", "start", "idle", tui, false), false, "start drain");
		assert.equal(wouldWake("note", "child", "cutoff", "cutoff", tui, false), false, "closing cutoff");

		for (const mode of ["print", "json"] as const) {
			assert.equal(wouldWake("note", "child", "live", "idle", extensionContext({ mode }), false), false, mode);
		}
	});
});
