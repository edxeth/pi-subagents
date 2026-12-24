import { writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { type Letter, listPendingLetters, type MoveTarget, readClaimedLetter, writeLetter } from "../inbox.ts";
import { assert, createTestDir, describe, it, join } from "../../../test/support/index.ts";

const LETTER_ID = "m-0000a1b2";

const FROM = { inbox: "/p.inbox", name: "root", agent: "", cwd: "/" };

const target = fc.record(
	{ callId: fc.string({ minLength: 1 }), invocation: fc.string({ minLength: 1 }) },
	{ noNullPrototype: true },
);

function letterWith(fields: Partial<Letter>) {
	const letter: Letter = { id: LETTER_ID, kind: "background", body: "b", replyTo: undefined, sentAt: 1, from: FROM };

	return { ...letter, ...fields };
}

void describe("the runtime-only target and origin of a background letter, for any value (review F14)", () => {
	void it("round-trips every well-formed target, with or without the operator's origin", () => {
		fc.assert(
			fc.property(target, fc.boolean(), (written: MoveTarget, operator) => {
				const inbox = join(createTestDir(), "child.jsonl.inbox");
				const sent = letterWith(operator ? { target: written, origin: "operator" } : { target: written });

				writeLetter(inbox, sent);
				const [name] = listPendingLetters(inbox);

				assert.ok(name);
				const read = readClaimedLetter({ id: LETTER_ID, path: join(inbox, name) });

				assert.deepEqual(read, sent);
			}),
			{ numRuns: 200 },
		);
	});

	void it("drops the whole letter for a target with a missing or wrong call id or invocation, also one of the earlier form that named a run and a start (review F3)", () => {
		const notText = fc.oneof(fc.constant(""), fc.integer(), fc.constant(null), fc.boolean(), fc.array(fc.string()));

		const badTarget = fc.oneof(
			fc.record({ callId: notText, invocation: fc.string({ minLength: 1 }) }),
			fc.record({ callId: fc.string({ minLength: 1 }), invocation: notText }),
			fc.record({ invocation: fc.string({ minLength: 1 }) }),
			fc.record(
				{ callId: fc.string({ minLength: 1 }), runId: fc.maxSafeInteger(), startedAt: fc.integer() },
				{ requiredKeys: ["callId"] },
			),
			fc.oneof(fc.string(), fc.integer(), fc.constant(null), fc.array(fc.string())),
		);

		const path = join(createTestDir(), `000000000000001-000000000001-${LETTER_ID}.json`);

		fc.assert(
			fc.property(badTarget, (value) => {
				writeFileSync(path, JSON.stringify({ ...stored(), target: value }));

				assert.equal(readClaimedLetter({ id: LETTER_ID, path }), undefined, JSON.stringify(value));
			}),
		);
	});

	void it("reads an origin only when it is the operator's, and as absent otherwise", () => {
		const path = join(createTestDir(), `000000000000001-000000000001-${LETTER_ID}.json`);

		fc.assert(
			fc.property(fc.oneof(fc.constant("operator"), fc.jsonValue()), (origin) => {
				writeFileSync(path, JSON.stringify({ ...stored(), origin }));
				const letter = readClaimedLetter({ id: LETTER_ID, path });

				assert.ok(letter);
				assert.equal(letter.origin, origin === "operator" ? "operator" : undefined);
			}),
		);
	});
});

function stored() {
	return { version: 1, id: LETTER_ID, kind: "background", body: "b", sentAt: 1, from: FROM };
}
