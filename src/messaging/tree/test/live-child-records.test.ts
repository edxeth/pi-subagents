import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import type { TestContext } from "node:test";
import { type MemberRecord, memberIdForInbox, ROOT_MEMBER_ID, writeMemberRecord } from "../tree-directory.ts";
import { type ProcessLivenessRow, readProcessLivenessRows } from "../../../process/process-table.ts";
import { countLiveChildRecords } from "../tree-members.ts";
import { assert, createTestDir, describe, it, waitUntil } from "../../../../test/support/index.ts";

const WRITTEN_AT = 1_000_000;

function writeMember(tree: string, inbox: string, state: MemberRecord["state"], pid: number, updatedAt = WRITTEN_AT) {
	const root = inbox === "root";

	writeMemberRecord(tree, {
		id: root ? ROOT_MEMBER_ID : memberIdForInbox(inbox),
		name: root ? "root" : inbox,
		agent: root ? undefined : "worker",
		inbox,
		parentInbox: root ? undefined : "root",
		sessionFile: undefined,
		cwd: "/repo",
		messageTo: "all",
		messageFrom: "all",
		state,
		pid,
		updatedAt,
	});
}

function table(rows: ProcessLivenessRow[] | undefined) {
	const asked: number[][] = [];

	const read = (pids: readonly number[]) => {
		asked.push([...pids]);

		return Promise.resolve(rows);
	};

	return { read, asked };
}

async function endedChildNobodyReaps(t: TestContext) {
	const holder = spawn("sh", ["-c", "cat <&3 >/dev/null & echo $!; exec cat"], {
		stdio: ["pipe", "pipe", "ignore", "pipe"],
	});

	t.after(() => holder.kill("SIGKILL"));
	const [stdin, stdout, , childInput] = holder.stdio;
	assert.ok(stdin && stdout && childInput instanceof Writable);
	const lines = createInterface({ input: stdout })[Symbol.asyncIterator]();
	const pid = Number((await lines.next()).value);

	stdin.write("the shell is now cat, which reaps no child\n");
	await lines.next();
	childInput.end();

	return pid;
}

void describe("children of a session that still run, read from their tree records, so a restarted lead neither calls a live child lost nor waits on a dead one", () => {
	void it("counts a running record whose process ps lists, started before the record, and no zombie", async () => {
		const tree = createTestDir();
		writeMember(tree, "root", "running", 10);
		writeMember(tree, "/sessions/live.jsonl.inbox", "running", 11);
		writeMember(tree, "/sessions/reused.jsonl.inbox", "running", 12);
		writeMember(tree, "/sessions/zombie.jsonl.inbox", "running", 13);
		writeMember(tree, "/sessions/gone.jsonl.inbox", "running", 14);
		writeMember(tree, "/sessions/exited.jsonl.inbox", "exited", 15);

		const ps = table([
			{ pid: 11, startedAt: WRITTEN_AT - 5000, zombie: false },
			{ pid: 12, startedAt: WRITTEN_AT + 60_000, zombie: false },
			{ pid: 13, startedAt: WRITTEN_AT - 5000, zombie: true },
		]);

		assert.equal(
			await countLiveChildRecords(tree, ps.read),
			1,
			"only the live child counts; a reused pid, a zombie and a missing pid do not",
		);
		assert.deepEqual(
			ps.asked.map((pids) => pids.toSorted((a, b) => a - b)),
			[[11, 12, 13, 14]],
			"one batched read of the running records, not the root or an exited one",
		);
	});

	void it("counts every running record when the process table cannot be read, so no live child is called lost", async () => {
		const tree = createTestDir();
		writeMember(tree, "/sessions/a.jsonl.inbox", "running", 21);
		writeMember(tree, "/sessions/b.jsonl.inbox", "running", 22);

		assert.equal(await countLiveChildRecords(tree, table(undefined).read), 2);
	});

	void it("reads nothing without a tree directory or without running records", async () => {
		const tree = createTestDir();
		writeMember(tree, "/sessions/done.jsonl.inbox", "exited", 31);
		const ps = table([]);

		assert.equal(await countLiveChildRecords(undefined, ps.read), 0);
		assert.equal(await countLiveChildRecords(createTestDir(), ps.read), 0);
		assert.equal(await countLiveChildRecords(tree, ps.read), 0);
		assert.deepEqual(ps.asked, [], "no ps run without a candidate");
	});

	void it("reads this platform's ps: this process counts for a record written now, not for one written before it started", async () => {
		const tree = createTestDir();
		writeMember(tree, "/sessions/now.jsonl.inbox", "running", process.pid, Date.now());
		writeMember(
			tree,
			"/sessions/before.jsonl.inbox",
			"running",
			process.pid,
			Date.now() - process.uptime() * 1000 - 60_000,
		);

		assert.equal(await countLiveChildRecords(tree, readProcessLivenessRows), 1);
	});

	void it("reads this platform's ps: a process that ended and a zombie do not count", async (t) => {
		const ended = Number(
			spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout,
		);

		const zombie = await endedChildNobodyReaps(t);

		await waitUntil(
			() =>
				spawnSync("ps", ["-o", "stat=", "-p", String(zombie)], { encoding: "utf8" })
					.stdout.trim()
					.startsWith("Z"),
			"a zombie",
			20_000,
		);
		const endedTree = createTestDir();
		writeMember(endedTree, "/sessions/ended.jsonl.inbox", "running", ended, Date.now());
		const zombieTree = createTestDir();
		writeMember(zombieTree, "/sessions/zombie.jsonl.inbox", "running", zombie, Date.now());

		assert.equal(await countLiveChildRecords(endedTree, readProcessLivenessRows), 0, "ps lists none of the pids");
		assert.equal(await countLiveChildRecords(zombieTree, readProcessLivenessRows), 0, "ps lists a zombie");
	});
});
