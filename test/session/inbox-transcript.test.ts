import { appendFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createRecordedLetterScanner, letterIdsInSession } from "../../src/session/inbox-transcript.ts";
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

function scanOnce(file: string, letterIds: string[]): string[] {
	return [...createRecordedLetterScanner(CUSTOM_TYPE).scan(file, new Set(letterIds))];
}

/** About 8 MiB of transcript: assistant replies that name the custom type in their text, so the cheap filter keeps them. */
function largeSession(): string {
	const reply = JSON.stringify({
		type: "message",
		message: { role: "assistant", content: `A ${CUSTOM_TYPE} came in. ${"x".repeat(1000)}` },
	});

	return sessionWith(Array.from({ length: 8 * 1024 }, () => reply));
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

		assert.deepEqual(scanOnce(file, ["m-00000001", "m-00000002", "m-00000003", "m-00000004", "m-00000005"]), [
			"m-00000001",
		]);
	});

	void it("skips a torn last line that a writer has not finished", () => {
		const file = sessionWith([JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "m-00000001" }))]);
		appendFileSync(file, '{"type":"custom_message","customType":"subagent_message","details":{"letterId":"m-0000');

		assert.deepEqual(scanOnce(file, ["m-00000001"]), ["m-00000001"]);
	});

	void it("finds nothing while the session file does not exist yet", () => {
		const missing = join(createTestDir(), "not-yet.jsonl");

		assert.deepEqual(scanOnce(missing, ["m-00000001"]), []);
	});
});

void describe("finding letters the session holds in memory (ADR 0006, Recover)", () => {
	void it("finds a letter only through the letter id in a custom message's details", () => {
		const session = SessionManager.inMemory("/repo");
		session.appendCustomMessageEntry(CUSTOM_TYPE, "envelope", true, { letterId: "m-00000001" });
		// The id as text in a user message and in another custom message's content; another custom type; a custom entry.
		session.appendMessage({ role: "user", content: "about m-00000002", timestamp: 0 });
		session.appendCustomMessageEntry(CUSTOM_TYPE, "quotes m-00000003", true, { letterId: "other" });
		session.appendCustomMessageEntry("subagent_result", "result", true, { letterId: "m-00000004" });
		session.appendCustomEntry(CUSTOM_TYPE, { letterId: "m-00000005" });
		session.appendCustomMessageEntry(CUSTOM_TYPE, "no details", true);

		assert.deepEqual([...letterIdsInSession(session.getEntries(), CUSTOM_TYPE)], ["m-00000001", "other"]);
	});
});

// Fable's review measured about 470 ms per whole-file scan of a 72 MB session, once a second while a letter waited.
void describe("scanning a growing transcript incrementally", () => {
	void it("reads a large transcript once, then only the bytes appended since the last scan", () => {
		const file = largeSession();
		const scanner = createRecordedLetterScanner(CUSTOM_TYPE);
		const pending = new Set(["m-0000000a"]);

		assert.deepEqual([...scanner.scan(file, pending)], []);
		assert.equal(scanner.bytesRead, statSync(file).size, "the first scan reads the whole file");

		const afterFirst = scanner.bytesRead;
		assert.deepEqual([...scanner.scan(file, pending)], []);
		assert.equal(scanner.bytesRead, afterFirst, "an unchanged file costs no read");

		const record = `${JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "m-0000000a" }))}\n`;
		appendFileSync(file, record);
		assert.deepEqual([...scanner.scan(file, pending)], ["m-0000000a"]);
		assert.equal(scanner.bytesRead, afterFirst + Buffer.byteLength(record), "only the appended entry is read");
	});

	void it("keeps a partial last line until its writer finishes it, across scans", () => {
		const file = sessionWith([JSON.stringify({ type: "session", id: "h" })]);
		const scanner = createRecordedLetterScanner(CUSTOM_TYPE);
		const pending = new Set(["m-0000000b"]);
		scanner.scan(file, pending);
		const before = scanner.bytesRead;
		// A multi-byte character sits across the split, so a scan that decoded the bytes it has would garble it.
		const record = `${JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "m-0000000b" }, "é".repeat(8)))}\n`;
		const bytes = Buffer.from(record);
		const split = bytes.indexOf(Buffer.from("é")) + 1;

		appendFileSync(file, bytes.subarray(0, split));
		assert.deepEqual([...scanner.scan(file, pending)], [], "half an entry is no record");
		appendFileSync(file, bytes.subarray(split));
		assert.deepEqual([...scanner.scan(file, pending)], ["m-0000000b"]);
		assert.equal(scanner.bytesRead, before + bytes.length, "each byte is read once");
	});

	void it("starts over when the session file is replaced by a shorter one", () => {
		const file = largeSession();
		const scanner = createRecordedLetterScanner(CUSTOM_TYPE);
		scanner.scan(file, new Set());
		writeFileSync(file, `${JSON.stringify(customMessageEntry(CUSTOM_TYPE, { letterId: "m-0000000c" }))}\n`);

		assert.deepEqual([...scanner.scan(file, new Set(["m-0000000c"]))], ["m-0000000c"]);
	});
});
