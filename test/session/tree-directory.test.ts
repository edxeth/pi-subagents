import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import {
	appendMessageLog,
	type MemberRecord,
	memberIdForInbox,
	readLastNamed,
	readMemberRecords,
	readMessageLog,
	writeLastNamed,
	writeMemberRecord,
} from "../../src/session/tree-directory.ts";
import { assert, createTestDir, describe, it, join } from "../support/index.ts";

const PRIVATE_FILE = 0o600;

const PRIVATE_FOLDER = 0o700;

const PERMISSION_BITS = 0o777;

function record(inbox: string, overrides: Partial<MemberRecord> = {}): MemberRecord {
	return {
		id: memberIdForInbox(inbox),
		name: "scout",
		agent: "worker",
		inbox,
		parentInbox: "/s/root.jsonl.inbox",
		sessionFile: inbox.replace(/\.inbox$/, ""),
		cwd: "/repo",
		messageTo: "parent, siblings",
		messageFrom: "parent, children",
		state: "running",
		pid: 42,
		updatedAt: 1,
		...overrides,
	};
}

void describe("the tree directory (ADR 0006, Transport and Identity; ticket 12)", () => {
	void it("reads back the member records its members wrote, in private folders and files", () => {
		const directory = join(createTestDir(), "tree");
		const scout = record("/s/scout.jsonl.inbox");

		const root = record("/s/root.jsonl.inbox", {
			id: "root",
			name: "root",
			agent: undefined,
			parentInbox: undefined,
			messageTo: "all",
			messageFrom: "all",
		});

		writeMemberRecord(directory, scout);
		writeMemberRecord(directory, root);
		writeMemberRecord(directory, { ...scout, state: "exited", updatedAt: 2 });

		const byId = new Map(readMemberRecords(directory).map((read) => [read.id, read]));
		assert.deepEqual(
			byId.get(scout.id),
			{ ...scout, state: "exited", updatedAt: 2 },
			"a later write replaces the record",
		);
		assert.deepEqual(byId.get("root"), root);
		assert.equal(statSync(directory).mode & PERMISSION_BITS, PRIVATE_FOLDER);
		assert.equal(statSync(join(directory, "members")).mode & PERMISSION_BITS, PRIVATE_FOLDER);
		assert.equal(statSync(join(directory, "members", `${scout.id}.json`)).mode & PERMISSION_BITS, PRIVATE_FILE);
		assert.deepEqual(
			readdirSync(join(directory, "members")).toSorted(),
			[`${scout.id}.json`, "root.json"].toSorted(),
			"no temporary file is left behind",
		);
	});

	void it("skips a record that is corrupt or claims an id its inbox does not give", () => {
		const directory = join(createTestDir(), "tree");
		const good = record("/s/good.jsonl.inbox");
		writeMemberRecord(directory, good);
		const members = join(directory, "members");
		const forged = record("/s/forged.jsonl.inbox");
		writeFileSync(join(members, "0badc0de.json"), JSON.stringify({ version: 1, ...forged, id: "0badc0de" }));
		writeFileSync(join(members, `${memberIdForInbox("/s/torn.jsonl.inbox")}.json`), '{"version":1,"id":');
		writeFileSync(join(members, "root.json"), JSON.stringify({ version: 1, ...forged, id: "root" }));

		assert.deepEqual(readMemberRecords(directory), [good]);
		assert.deepEqual(readMemberRecords(join(createTestDir(), "none")), [], "a missing directory has no members");
		assert.throws(() => writeMemberRecord(directory, { ...good, id: "../x" }), /Not a tree member id/);
	});

	void it("derives a member id from the inbox, so the same session keeps its id", () => {
		assert.equal(memberIdForInbox("/s/a.jsonl.inbox"), memberIdForInbox("/s/a.jsonl.inbox"));
		assert.notEqual(memberIdForInbox("/s/a.jsonl.inbox"), memberIdForInbox("/s/b.jsonl.inbox"));
		assert.match(memberIdForInbox("/s/a.jsonl.inbox"), /^[0-9a-f]{8}$/);
	});

	void it("keeps what each sender's names last resolved to", () => {
		const directory = join(createTestDir(), "tree");
		assert.deepEqual(readLastNamed(directory, "root"), new Map());
		writeLastNamed(directory, "root", new Map([["scout", "1a2b3c4d"]]));
		writeLastNamed(directory, "1a2b3c4d", new Map([["root/scout", "0f0f0f0f"]]));

		assert.deepEqual(readLastNamed(directory, "root"), new Map([["scout", "1a2b3c4d"]]));
		assert.deepEqual(readLastNamed(directory, "1a2b3c4d"), new Map([["root/scout", "0f0f0f0f"]]));
		assert.equal(statSync(join(directory, "names", "root.json")).mode & PERMISSION_BITS, PRIVATE_FILE);
	});

	void it("logs message metadata, one line per message, never the body", () => {
		const directory = join(createTestDir(), "tree");

		const entry = {
			time: 5,
			sender: "root",
			receiver: "1a2b3c4d",
			id: "m-0000aaaa",
			kind: "note",
			bytes: 11,
			verdict: "accepted",
		} as const;

		appendMessageLog(directory, entry);
		appendMessageLog(directory, { ...entry, id: undefined, verdict: "refused" });

		assert.deepEqual(readMessageLog(directory), [entry, { ...entry, id: undefined, verdict: "refused" }]);
		const text = readFileSync(join(directory, "log.jsonl"), "utf8");
		assert.deepEqual(Object.keys(JSON.parse(text.split("\n")[0])).toSorted(), [
			"bytes",
			"id",
			"kind",
			"receiver",
			"sender",
			"time",
			"verdict",
		]);
		assert.equal(statSync(join(directory, "log.jsonl")).mode & PERMISSION_BITS, PRIVATE_FILE);
	});

	// A question declined without a letter (no running parent process) says why; other entries carry no detail.
	void it("logs a declined verdict with its detail", () => {
		const directory = join(createTestDir(), "tree");

		const entry = {
			time: 5,
			sender: "1a2b3c4d",
			receiver: "root",
			id: undefined,
			kind: "question",
			bytes: 11,
			verdict: "declined",
			detail: "no running parent process",
		} as const;

		appendMessageLog(directory, entry);

		assert.deepEqual(readMessageLog(directory), [entry]);
	});
});
