import { writeFileSync } from "node:fs";
import * as fc from "fast-check";
import { readChildStateSidecar, writeChildStateSidecar } from "../../src/child-state/child-state-sidecar.ts";
import { readClaimedLetter } from "../../src/messaging/inbox.ts";
import { isJsonObject, type JsonValue, readJsonNumber, readJsonString } from "../../src/session/session-json.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";
import { childStateFixture } from "../support/observation-sessions.ts";

const KINDS = ["note", "request", "question", "interrupt", "background"];

const LETTER_ID = "m-0000a1b2";

const stoppedCall = fc.record({ name: fc.string(), args: fc.string(), ranMs: fc.integer() }, { noNullPrototype: true });

const validInterrupt = fc.record(
	{
		letterId: fc.string(),
		at: fc.integer(),
		stopped: fc.array(stoppedCall, { maxLength: 4 }),
		resumedAt: fc.integer(),
	},
	{ requiredKeys: ["letterId", "at", "stopped"], noNullPrototype: true },
);

function callIsValid(call: JsonValue) {
	return (
		isJsonObject(call) &&
		readJsonString(call.name) !== undefined &&
		readJsonString(call.args) !== undefined &&
		readJsonNumber(call.ranMs) !== undefined
	);
}

function isValidInterrupt(value: JsonValue | undefined) {
	if (!isJsonObject(value) || !Array.isArray(value.stopped)) return false;

	return (
		readJsonString(value.letterId) !== undefined &&
		readJsonNumber(value.at) !== undefined &&
		value.stopped.every(callIsValid)
	);
}

void describe("decoding the interrupt in stored formats (plan section 4)", () => {
	void it("reads a letter's kind only when it is one of the four kinds, and drops any other letter whole", () => {
		const dir = createTestDir();
		const path = join(dir, `000000000000001-000000000001-${LETTER_ID}.json`);

		fc.assert(
			fc.property(fc.oneof(fc.constantFrom(...KINDS), fc.string(), fc.jsonValue()), (kind) => {
				const from = { inbox: "/p.inbox", name: "root", agent: "", cwd: "/" };
				writeFileSync(path, JSON.stringify({ version: 1, id: LETTER_ID, kind, body: "b", sentAt: 1, from }));
				const letter = readClaimedLetter({ id: LETTER_ID, path });

				const known = KINDS.find((candidate) => candidate === kind);

				if (known) assert.equal(letter?.kind, known);
				else assert.equal(letter, undefined);
			}),
		);
	});

	void it("round-trips a well-formed interrupt field through the state file", () => {
		const file = join(createTestDir(), "child.jsonl");

		fc.assert(
			fc.property(validInterrupt, (interrupt) => {
				writeChildStateSidecar(file, childStateFixture({ interrupt }));
				const read = readChildStateSidecar(file);

				assert.equal(read.kind, "ok");
				assert.deepEqual(read.kind === "ok" ? read.state.interrupt : undefined, interrupt);
			}),
		);
	});

	void it("drops a malformed interrupt field and still reads the rest of the state file", () => {
		const file = join(createTestDir(), "child.jsonl");

		fc.assert(
			fc.property(fc.jsonValue(), (value) => {
				const snapshot = { version: 1, ...childStateFixture(), interrupt: value };
				writeFileSync(`${file}.state`, JSON.stringify(snapshot));
				const read = readChildStateSidecar(file);

				assert.equal(read.kind, "ok");

				if (read.kind === "ok" && !isValidInterrupt(value)) assert.equal(read.state.interrupt, undefined);
			}),
		);
	});
});
