import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	claimLetter,
	countUnreadFrom,
	createLetterId,
	deleteClaimedLetter,
	inboxPathForSession,
	type Letter,
	listClaimedLetters,
	listPendingLetters,
	peekPendingLetter,
	pruneStaleReceipts,
	readClaimedLetter,
	takeReceipt,
	writeLetter,
	writeReceipt,
} from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

/** The letter id at the end of a letter file name. */
const LETTER_ID_IN_NAME = /(m-[0-9a-f]{8})\.json$/;

const INBOX_MODULE_URL = new URL("../../src/session/inbox.ts", import.meta.url).href;

let freshModules = 0;

/** Load the inbox module again as a separate instance, as a new process would. */
async function loadFreshInboxModule(): Promise<typeof import("../../src/session/inbox.ts")> {
	freshModules += 1;

	return import(`${INBOX_MODULE_URL}?instance=${freshModules}`);
}

/** Permission bits only, as `ls -l` shows them. */
function modeOf(path: string): number {
	return statSync(path).mode & 0o777;
}

function letter(overrides: Partial<Letter> = {}): Letter {
	return {
		id: createLetterId(),
		kind: "note",
		body: "Use the v2 schema in src/db.ts.",
		replyTo: undefined,
		sentAt: 1_700_000_000_000,
		from: { inbox: "/sessions/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" },
		...overrides,
	};
}

void describe("tree inbox transport (ADR 0006, Transport)", () => {
	void it("puts the inbox beside the session file", () => {
		assert.equal(inboxPathForSession("/s/child.jsonl"), "/s/child.jsonl.inbox");
	});

	void it("writes a letter with mode 0600 into an inbox folder with mode 0700, leaving no temporary file", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const sent = letter();

		writeLetter(inbox, sent);

		assert.equal(modeOf(inbox), 0o700);
		const names = readdirSync(inbox);
		assert.deepEqual(names, listPendingLetters(inbox));
		assert.equal(names.length, 1);
		assert.equal(modeOf(join(inbox, names[0])), 0o600);
	});

	void it("lists letters in arrival order and ignores files that are not letters", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const earlier = letter({ sentAt: 1_700_000_000_100 });
		const later = letter({ sentAt: 1_700_000_000_500 });

		writeLetter(inbox, earlier);
		writeLetter(inbox, later);
		writeFileSync(join(inbox, ".m-00000000.tmp"), "half a letter");
		writeFileSync(join(inbox, "notes.txt"), "not a letter");

		const claimedIds = listPendingLetters(inbox).map((name) => claimLetter(inbox, name)?.id);
		assert.deepEqual(claimedIds, [earlier.id, later.id]);
	});

	void it("keeps the write order of letters sent in the same millisecond, whatever their ids", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		// A correction must never be read before the instruction it corrects.
		const instruction = letter({ id: "m-ffffffff" });
		const correction = letter({ id: "m-00000000" });

		writeLetter(inbox, instruction);
		writeLetter(inbox, correction);

		const claimedIds = listPendingLetters(inbox).map((name) => claimLetter(inbox, name)?.id);
		assert.deepEqual(claimedIds, ["m-ffffffff", "m-00000000"]);
	});

	void it("keeps the write order when the clock steps backwards between two sends", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const instruction = letter({ sentAt: 1_700_000_000_000 });
		// The clock stepped back one second (an NTP correction) before the correction was sent.
		const correction = letter({ sentAt: 1_699_999_999_000 });

		writeLetter(inbox, instruction);
		writeLetter(inbox, correction);

		const claimedIds = listPendingLetters(inbox).map((name) => claimLetter(inbox, name)?.id);
		assert.deepEqual(claimedIds, [instruction.id, correction.id]);
	});

	void it("sorts a letter from a restarted sender with an earlier clock after the letters already queued", async () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const claimedEarlier = letter({ sentAt: 1_700_000_000_000 });
		const pending = letter({ sentAt: 1_700_000_000_005 });

		writeLetter(inbox, claimedEarlier);
		writeLetter(inbox, pending);
		const [claimedName] = listPendingLetters(inbox);
		assert.equal(claimLetter(inbox, claimedName)?.id, claimedEarlier.id);

		// A fresh module instance stands for a new sender process: nothing of the first one's memory survives.
		const restarted = await loadFreshInboxModule();
		const afterRestart = letter({ sentAt: 1_699_999_999_000 });
		restarted.writeLetter(inbox, afterRestart);

		const pendingNames = listPendingLetters(inbox);
		assert.deepEqual(
			pendingNames.map((name) => LETTER_ID_IN_NAME.exec(name)?.[1]),
			[pending.id, afterRestart.id],
		);
		// The claimed letter, which a recovery shows again, still sorts before the new one.
		assert.deepEqual([pendingNames[1], claimedName].toSorted(), [claimedName, pendingNames[1]]);
	});

	void it("floors the order at a claimed letter when nothing is pending", async () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		writeLetter(inbox, letter({ sentAt: 1_700_000_000_000 }));
		const [claimedName] = listPendingLetters(inbox);
		claimLetter(inbox, claimedName);

		const restarted = await loadFreshInboxModule();
		restarted.writeLetter(inbox, letter({ sentAt: 1_699_999_999_000 }));
		const [newName] = listPendingLetters(inbox);

		// A recovery shows claimed letters again (ADR 0006, "Recover"); the new letter must still come after them.
		assert.deepEqual([newName, claimedName].toSorted(), [claimedName, newName]);
	});

	void it("lists nothing for an inbox that does not exist yet", () => {
		assert.deepEqual(listPendingLetters(join(createTestDir(), "missing.inbox")), []);
	});

	void it("claims a letter once by renaming it into claimed/, and reads it back unchanged", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const sent = letter({ kind: "request", replyTo: "m-0000abcd", body: "/skill:x and /cmd stay text" });
		writeLetter(inbox, sent);
		const [name] = listPendingLetters(inbox);

		const claimed = claimLetter(inbox, name);
		const second = claimLetter(inbox, name);

		assert.ok(claimed);
		assert.equal(second, undefined, "a second consumer must not take the same letter");
		assert.equal(claimed.path, join(inbox, "claimed", name));
		assert.equal(modeOf(join(inbox, "claimed")), 0o700);
		assert.deepEqual(listPendingLetters(inbox), []);
		assert.deepEqual(readClaimedLetter(claimed), sent);

		deleteClaimedLetter(claimed.path);
		assert.equal(existsSync(claimed.path), false);
	});

	void it("lists the claimed letters oldest first, none when nothing was claimed", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		assert.deepEqual(listClaimedLetters(inbox), []);
		const earlier = letter({ sentAt: 1_700_000_000_100 });
		const later = letter({ sentAt: 1_700_000_000_500 });
		writeLetter(inbox, later);
		writeLetter(inbox, earlier);
		const claimed = listPendingLetters(inbox).map((name) => claimLetter(inbox, name));
		writeFileSync(join(inbox, "claimed", "notes.txt"), "not a letter");

		assert.deepEqual(listClaimedLetters(inbox), claimed);
		assert.deepEqual(
			listClaimedLetters(inbox).map((each) => each.id),
			[later.id, earlier.id],
			"arrival order: the later send was written first",
		);
	});

	void it("reads a corrupt letter as undefined but keeps its id from the file name", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		mkdirSync(inbox, { recursive: true });
		writeFileSync(join(inbox, "001700000000000-000000000001-m-0badf00d.json"), "{not json");
		writeFileSync(
			join(inbox, "001700000000001-000000000001-m-0badf00e.json"),
			JSON.stringify({ version: 1, id: "m-0badf00e" }),
		);
		writeFileSync(
			join(inbox, "001700000000002-000000000001-m-0badf00f.json"),
			JSON.stringify({ ...letter({ id: "m-11111111" }), version: 1 }),
		);

		const claimed = listPendingLetters(inbox).map((name) => claimLetter(inbox, name));

		assert.deepEqual(
			claimed.map((entry) => entry?.id),
			["m-0badf00d", "m-0badf00e", "m-0badf00f"],
		);
		assert.deepEqual(
			claimed.map((entry) => (entry ? readClaimedLetter(entry) : "unclaimed")),
			[undefined, undefined, undefined],
			"malformed JSON, a missing field, and an id that differs from the file name are all corrupt",
		);
	});

	void it("hands a receipt to the sender once and removes it", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const receipt = { id: "m-12345678", verdict: "accepted" as const, detail: "running bash for 4s" };

		assert.equal(takeReceipt(inbox, receipt.id), undefined);
		writeReceipt(inbox, receipt);

		assert.equal(modeOf(join(inbox, "receipts")), 0o700);
		assert.equal(modeOf(join(inbox, "receipts", "m-12345678.json")), 0o600);
		assert.deepEqual(takeReceipt(inbox, receipt.id), receipt);
		assert.equal(takeReceipt(inbox, receipt.id), undefined);
	});

	// A receipt from a receiver that still counted per-task budgets may name the budget: it reads as a plain drop.
	void it("ignores a budget field in a receipt from an older receiver: the drop is a plain drop", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "parent.jsonl"));
		mkdirSync(join(inbox, "receipts"), { recursive: true });
		writeFileSync(
			join(inbox, "receipts", "m-12345679.json"),
			JSON.stringify({ id: "m-12345679", verdict: "dropped", detail: "the pair budget is spent", budget: "pair" }),
		);

		assert.deepEqual(takeReceipt(inbox, "m-12345679"), {
			id: "m-12345679",
			verdict: "dropped",
			detail: "the pair budget is spent",
		});
	});

	// ADR 0006, "Flow control": the sender's in-flight limit counts its own unread letters; file names carry no sender.
	void it("counts the unread letters of one sender, claimed ones included until deleted; other senders' letters do not count", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const parent = { inbox: "/s/root.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };
		const sibling = { inbox: "/s/white.jsonl.inbox", name: "white", agent: "worker", cwd: "/repo" };

		const send = (from: typeof parent) =>
			writeLetter(inbox, {
				id: createLetterId(),
				kind: "note",
				body: "x",
				replyTo: undefined,
				sentAt: Date.now(),
				from,
			});

		for (const from of [parent, parent, parent, sibling]) send(from);
		assert.equal(countUnreadFrom(inbox, parent.inbox), 3);
		const [first] = listPendingLetters(inbox);
		const claimed = claimLetter(inbox, first);
		assert.equal(countUnreadFrom(inbox, parent.inbox), 3, "a claimed letter is unread until the transcript records it");
		deleteClaimedLetter(claimed?.path ?? "");
		assert.equal(countUnreadFrom(inbox, parent.inbox), 2, "a recorded letter is deleted, and read");
		assert.equal(countUnreadFrom(inbox, sibling.inbox), 1);
		assert.equal(peekPendingLetter(inbox, first), undefined, "a claimed letter is gone from the pending folder");
		assert.equal(
			countUnreadFrom(inboxPathForSession(join(createTestDir(), "none.jsonl")), parent.inbox),
			0,
			"no inbox yet",
		);
	});

	void it("fails loudly on a receipt it cannot read, naming the file", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		mkdirSync(join(inbox, "receipts"), { recursive: true });
		writeFileSync(join(inbox, "receipts", "m-12345678.json"), "{}");

		assert.throws(() => takeReceipt(inbox, "m-12345678"), /m-12345678\.json/);
	});

	void it("prunes receipts no sender collected within the age limit", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		writeReceipt(inbox, { id: "m-00000001", verdict: "accepted", detail: "idle" });
		writeReceipt(inbox, { id: "m-00000002", verdict: "dropped", detail: "rule" });
		const stale = new Date(Date.now() - 60_000);
		utimesSync(join(inbox, "receipts", "m-00000001.json"), stale, stale);

		pruneStaleReceipts(inbox, 30_000);

		assert.deepEqual(readdirSync(join(inbox, "receipts")), ["m-00000002.json"]);
		pruneStaleReceipts(join(createTestDir(), "missing.inbox"), 30_000);
	});

	void it("writes letters as JSON a reader outside this module can parse", () => {
		const inbox = inboxPathForSession(join(createTestDir(), "child.jsonl"));
		const sent = letter({ replyTo: "m-0000abcd" });
		writeLetter(inbox, sent);
		const [name] = readdirSync(inbox);

		assert.deepEqual(JSON.parse(readFileSync(join(inbox, name), "utf8")), { version: 1, ...sent });
	});
});
