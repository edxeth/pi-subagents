import { duplicateRefusal, endDuplicateWindow } from "../duplicate-letters.ts";
import type { Letter } from "../../session/inbox.ts";
import { assert, describe, it } from "../../../test/support/index.ts";

const FROM = { inbox: "/s/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

function interrupt(id: string, sentAt: number) {
	const sent: Letter = { id, kind: "interrupt", body: "Stop this call.", replyTo: undefined, sentAt, from: FROM };

	return sent;
}

void describe("duplicate interrupts (plan section 4)", () => {
	void it("drops a retry sent before the first interrupt's new run, and passes the same text aimed at that new run", () => {
		const slot = {};

		assert.equal(duplicateRefusal(slot, interrupt("m-00000001", 1000)), undefined);
		assert.match(
			duplicateRefusal(slot, interrupt("m-00000002", 1200)) ?? "",
			/duplicate/,
			"a retry of the same interrupt",
		);

		endDuplicateWindow(slot, "m-00000001", 1500);

		assert.equal(duplicateRefusal(slot, interrupt("m-00000003", 2000)), undefined, "a new interrupt of the next run");
		assert.match(duplicateRefusal(slot, interrupt("m-00000004", 2100)) ?? "", /duplicate/, "and its own retry");
	});
});
