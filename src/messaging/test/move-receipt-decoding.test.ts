import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { takeMoveReceipt, writeMoveReceipt } from "../inbox.ts";
import type { JsonObject } from "../../session/session-json.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";

const ID = "m-0000000a";

const moved = fc.record({
	callId: fc.string({ minLength: 1 }),
	jobId: fc.string({ minLength: 1 }),
	command: fc.string(),
	ranMs: fc.nat(),
	nested: fc.boolean(),
	otherCalls: fc.array(fc.string()),
	stoppable: fc.boolean(),
});

const REQUIRED = ["callId", "jobId", "command", "ranMs", "nested", "otherCalls", "stoppable"] as const;

function readStored(receipt: JsonObject) {
	const inbox = join(createTestDir(), "child.jsonl.inbox");
	const receipts = join(inbox, "receipts");

	mkdirSync(receipts, { recursive: true });
	writeFileSync(join(receipts, `${ID}.moved.json`), JSON.stringify(receipt));

	return takeMoveReceipt(inbox, ID);
}

void describe("a move receipt proves only what it decodes to (review F5)", () => {
	void it("decodes every receipt the child's runtime writes for a move to the same facts", () => {
		fc.assert(
			fc.property(moved, (facts) => {
				const inbox = join(createTestDir(), "child.jsonl.inbox");

				writeMoveReceipt(inbox, ID, { moved: true, ...facts });
				assert.deepEqual(takeMoveReceipt(inbox, ID), { kind: "moved", ...facts });
			}),
			{ numRuns: 100 },
		);
	});

	void it("reads a moved receipt that lacks any fact the texts use, or has it of another type, as unreadable, never with an invented job id", () => {
		const broken = fc
			.tuple(moved, fc.constantFrom(...REQUIRED), fc.option(fc.dictionary(fc.string(), fc.string())))
			.map(([facts, field, replacement]) => {
				const receipt: JsonObject = Object.assign({ moved: true }, facts);

				if (replacement === null) delete receipt[field];
				else receipt[field] = replacement;

				return receipt;
			});

		fc.assert(
			fc.property(broken, (receipt) => {
				assert.equal(readStored(receipt)?.kind, "unreadable", JSON.stringify(receipt));
			}),
			{ numRuns: 100 },
		);
	});

	void it("reads a receipt without a verdict, or a refusal without its reason, as unreadable, never as a refusal", () => {
		for (const receipt of [{}, { moved: "yes" }, { moved: false }, { moved: false, reason: "" }, { reason: "x" }]) {
			assert.equal(readStored(receipt)?.kind, "unreadable", JSON.stringify(receipt));
		}
	});

	void it("hands a refusal to the sender once and removes it", () => {
		const inbox = join(createTestDir(), "child.jsonl.inbox");

		writeMoveReceipt(inbox, ID, { moved: false, reason: "that bash call already ended" });
		assert.deepEqual(takeMoveReceipt(inbox, ID), { kind: "not moved", reason: "that bash call already ended" });
		assert.equal(takeMoveReceipt(inbox, ID), undefined);
		assert.deepEqual(readdirSync(join(inbox, "receipts")), []);
	});
});
