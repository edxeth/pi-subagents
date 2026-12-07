import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	type Letter,
	listPendingLetters,
	readClaimedLetter,
	takeMoveReceipt,
	writeLetter,
	writeMoveReceipt,
} from "../inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";

const FROM = { inbox: "/s/root.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

function newInbox() {
	return inboxPathForSession(join(createTestDir(), "child.jsonl"));
}

function readBack(inbox: string) {
	const [name] = listPendingLetters(inbox);

	assert.ok(name);
	const claimed = claimLetter(inbox, name);

	assert.ok(claimed);

	return readClaimedLetter(claimed);
}

function background(overrides: Partial<Letter> = {}) {
	const letter: Letter = {
		id: createLetterId(),
		kind: "background",
		body: "Look at the log.",
		replyTo: undefined,
		sentAt: 1,
		from: FROM,
		...overrides,
	};

	return letter;
}

void describe("the stored background letter (plan section 3, review F3)", () => {
	void it("round-trips kind background and the runtime-written operator origin", () => {
		const inbox = newInbox();
		const sent = background({ origin: "operator" });

		writeLetter(inbox, sent);
		assert.deepEqual(readBack(inbox), sent);
	});

	void it("round-trips the runtime-written target of a move", () => {
		for (const target of [{ callId: "toolu_01/2", invocation: "0123456789abcdef0123456789abcdef" }]) {
			const inbox = newInbox();
			const sent = background({ origin: "operator", target });

			writeLetter(inbox, sent);
			assert.deepEqual(readBack(inbox), sent);
		}
	});

	void it("reads a letter whose target cannot be read as unreadable, so the move never falls back to another call", () => {
		for (const target of [
			{},
			{ callId: "" },
			{ callId: 7 },
			{ callId: "c" },
			{ callId: "c", runId: 3, startedAt: 5 },
			{ callId: "c", invocation: "" },
			{ callId: "c", invocation: 7 },
			"c",
		]) {
			const inbox = newInbox();

			writeLetter(inbox, background());
			const path = join(inbox, listPendingLetters(inbox)[0] ?? "");

			writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), target }));
			assert.equal(readBack(inbox), undefined, JSON.stringify(target));
		}
	});

	void it("writes no origin field for an ordinary letter, and reads none back", () => {
		const inbox = newInbox();
		const sent = background();

		writeLetter(inbox, sent);
		const [name] = listPendingLetters(inbox);

		assert.equal("origin" in JSON.parse(readFileSync(join(inbox, name ?? ""), "utf8")), false);
		assert.deepEqual(readBack(inbox), sent);
	});

	void it("ignores an origin that is not the operator's: a hand-written value grants nothing and keeps the letter", () => {
		for (const origin of ["admin", "OPERATOR", 1, { by: "operator" }]) {
			const inbox = newInbox();
			const sent = background();

			writeLetter(inbox, sent);
			const path = join(inbox, listPendingLetters(inbox)[0] ?? "");

			writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), origin }));
			assert.deepEqual(readBack(inbox), sent, JSON.stringify(origin));
		}
	});
});

void describe("the move receipt (review F2: written once, never replayed)", () => {
	void it("hands the move receipt to the sender once and removes it", () => {
		const inbox = newInbox();

		writeMoveReceipt(inbox, "m-0000000a", { moved: false, reason: "that bash call already ended" });
		assert.deepEqual(takeMoveReceipt(inbox, "m-0000000a"), {
			kind: "not moved",
			reason: "that bash call already ended",
		});
		assert.equal(takeMoveReceipt(inbox, "m-0000000a"), undefined);
		assert.deepEqual(readdirSync(join(inbox, "receipts")), []);
	});

	void it("reads no move receipt before one is written", () => {
		assert.equal(takeMoveReceipt(newInbox(), "m-0000000b"), undefined);
	});
});
