import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findRecordedLetterIds } from "../../src/session/inbox-transcript.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

const CUSTOM_TYPE = "subagent_message";

function customMessageEntry(customType: string, details: { letterId: string }, content = "envelope") {
	return { type: "custom_message", id: "e1", parentId: null, customType, content, display: true, details };
}

function sessionWith(lines: string[]): string {
	const file = join(createTestDir(), "child.jsonl");
	writeFileSync(file, `${lines.join("\n")}\n`);

	return file;
}

void describe("finding recorded letters in the receiver's transcript (ADR 0006, Delete)", () => {
	void it("finds a letter only through the letter id in a custom message's details", () => {
		const file = sessionWith([
			JSON.stringify({ type: "session", id: "h" }),
			JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "m-00000001" })),
			// The id appears as text in a user message, an assistant message, and another
			// custom message's content: a substring test would count each of them.
			JSON.stringify({ type: "message", message: { role: "user", content: "about m-00000002" } }),
			JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "other" }, "quotes m-00000003")),
			JSON.stringify(customMessageEntry("subagent_result", { letterId: "m-00000004" })),
			JSON.stringify({ type: "custom", customType: CUSTOM_TYPE, data: { letterId: "m-00000005" } }),
		]);

		const found = findRecordedLetterIds(
			file,
			CUSTOM_TYPE,
			new Set(["m-00000001", "m-00000002", "m-00000003", "m-00000004", "m-00000005"]),
		);

		assert.deepEqual([...found], ["m-00000001"]);
	});

	void it("skips a torn last line that a writer has not finished", () => {
		const file = sessionWith([JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "m-00000001" }))]);
		appendFileSync(file, '{"type":"custom_message","customType":"subagent_message","details":{"letterId":"m-0000');

		assert.deepEqual([...findRecordedLetterIds(file, CUSTOM_TYPE, new Set(["m-00000001"]))], ["m-00000001"]);
	});

	void it("finds nothing while the session file does not exist yet", () => {
		const missing = join(createTestDir(), "not-yet.jsonl");

		assert.deepEqual([...findRecordedLetterIds(missing, CUSTOM_TYPE, new Set(["m-00000001"]))], []);
	});
});
