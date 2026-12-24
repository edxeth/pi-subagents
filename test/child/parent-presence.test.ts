import { spawnSync } from "node:child_process";
import { parentSessionGone } from "../../src/child/parent-presence.ts";
import { claimRootOwnership } from "../../src/messaging/tree/root-owner.ts";
import {
	type MemberRecord,
	memberIdForInbox,
	ROOT_MEMBER_ID,
	writeMemberRecord,
} from "../../src/messaging/tree/tree-directory.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

const PARENT_INBOX = "/sessions/lead.jsonl.inbox";

const ROOT_INBOX = "/sessions/top.jsonl.inbox";

function deadPid() {
	return Number(
		spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" }).stdout,
	);
}

const LIVE_LAUNCHER = { PI_SUBAGENT_PARENT_PID: String(process.pid) };

function deadLauncher() {
	return { PI_SUBAGENT_PARENT_PID: String(deadPid()) };
}

function writeParent(tree: string, inbox: string, root: boolean, state: MemberRecord["state"], pid: number) {
	writeMemberRecord(tree, {
		id: root ? ROOT_MEMBER_ID : memberIdForInbox(inbox),
		name: root ? "root" : "lead",
		agent: root ? undefined : "worker",
		inbox,
		parentInbox: root ? undefined : ROOT_INBOX,
		sessionFile: undefined,
		cwd: "/repo",
		messageTo: "all",
		messageFrom: "all",
		state,
		pid,
		updatedAt: 1,
	});
}

void describe("a question's parent without a running process", () => {
	void it("is judged by the launcher's pid when there is no tree directory or no record of the parent", () => {
		assert.equal(parentSessionGone(undefined, PARENT_INBOX, deadLauncher()), true);
		assert.equal(parentSessionGone(undefined, PARENT_INBOX, LIVE_LAUNCHER), false);
		const tree = createTestDir();
		assert.equal(parentSessionGone(tree, PARENT_INBOX, deadLauncher()), true);
		assert.equal(parentSessionGone(tree, PARENT_INBOX, LIVE_LAUNCHER), false);
	});

	void it("is not gone while the parent's record runs in a live process, whoever launched the child", () => {
		const tree = createTestDir();
		writeParent(tree, PARENT_INBOX, false, "running", process.pid);

		assert.equal(parentSessionGone(tree, PARENT_INBOX, deadLauncher()), false);
	});

	void it("is gone when the parent's record has exited, or runs in a dead process, whoever launched the child", () => {
		const exited = createTestDir();
		writeParent(exited, PARENT_INBOX, false, "exited", process.pid);
		const crashed = createTestDir();
		writeParent(crashed, PARENT_INBOX, false, "running", deadPid());

		assert.equal(parentSessionGone(exited, PARENT_INBOX, LIVE_LAUNCHER), true);
		assert.equal(parentSessionGone(crashed, PARENT_INBOX, LIVE_LAUNCHER), true);
	});

	void it("for the top-level session, is not gone while a live process holds its claim, and gone without one", () => {
		const tree = createTestDir();
		writeParent(tree, ROOT_INBOX, true, "exited", deadPid());

		assert.equal(parentSessionGone(tree, ROOT_INBOX, LIVE_LAUNCHER), true);
		assert.ok(claimRootOwnership(tree, { pid: process.pid, alive: () => false }).owned);
		assert.equal(parentSessionGone(tree, ROOT_INBOX, deadLauncher()), false);
	});
});
