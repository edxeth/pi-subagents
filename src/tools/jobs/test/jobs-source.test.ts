import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { inboxPathForSession } from "../../../session/inbox.ts";
import { type ChildJob, writeChildStateSidecar } from "../../../session/child-state-sidecar.ts";
import { memberIdForInbox, ROOT_MEMBER_ID, writeMemberRecord } from "../../../session/tree-directory.ts";
import { assert, createTestDir, describe, it } from "../../../../test/support/index.ts";
import { childStateFixture } from "../../../../test/support/observation-sessions.ts";
import { jobLog, memberJobs } from "../jobs-source.ts";
import { job } from "./jobs-overlay.fixture.ts";

function childJob(id: string) {
	return {
		id,
		command: "sleep 30",
		state: "running",
		startedAt: Date.now(),
		logPath: `/logs/${id}.log`,
	} satisfies ChildJob;
}

function tree() {
	const dir = createTestDir();
	const directory = join(dir, "tree");
	const self = join(dir, "self.jsonl");
	const env = { PI_SUBAGENT_TREE_DIR: directory, PI_SUBAGENT_SESSION: self };

	const add = (name: string, parent: string, state: "running" | "exited", stateAt = Date.now()) => {
		const sessionFile = join(dir, `${name}.jsonl`);
		const inbox = inboxPathForSession(sessionFile);

		writeMemberRecord(directory, {
			id: memberIdForInbox(inbox),
			name,
			agent: "worker",
			inbox,
			parentInbox: inboxPathForSession(parent),
			sessionFile,
			cwd: dir,
			messageTo: "all",
			messageFrom: "all",
			state,
			pid: process.pid,
			updatedAt: Date.now(),
		});
		writeChildStateSidecar(
			sessionFile,
			childStateFixture({ updatedAt: stateAt, jobs: [childJob(`j-${Buffer.from(name).toString("hex").slice(0, 4)}`)] }),
		);

		return sessionFile;
	};

	return { env, self, add, directory, dir, session: (name: string) => join(dir, `${name}.jsonl`) };
}

void describe("the jobs the overlay lists", () => {
	void it("walks through a finished member to the running one below it, lists only running members, and names the branch's first hop", () => {
		const { env, self, add, session } = tree();

		add("active", self, "running");
		add("ended", self, "exited");
		add("survivor", session("ended"), "running");
		const listed = memberJobs(env, self, { isProcessAlive: () => true });

		assert.deepEqual(
			listed.map((member) => [member.owner.name, member.owner.via.name, member.owner.via.running, member.jobs.length]),
			[
				["active", "active", true, 1],
				["survivor", "ended", false, 1],
			],
		);
	});

	void it("addresses each member by its tree path from root, the form subagent_message takes", () => {
		const { env, self, add, session, directory, dir } = tree();
		const rootInbox = join(dir, "root.inbox");

		writeMemberRecord(directory, {
			id: ROOT_MEMBER_ID,
			name: "root",
			agent: "",
			inbox: rootInbox,
			parentInbox: undefined,
			sessionFile: join(dir, "root.jsonl"),
			cwd: dir,
			messageTo: "all",
			messageFrom: "all",
			state: "running",
			pid: process.pid,
			updatedAt: Date.now(),
		});
		add("api-builder", self, "running");
		add("seed-worker", session("api-builder"), "running");

		const listed = memberJobs({ ...env, PI_SUBAGENT_PARENT_INBOX: rootInbox, PI_SUBAGENT_NAME: "lead" }, self, {
			isProcessAlive: () => true,
		});

		assert.deepEqual(
			listed.map((member) => member.owner.address),
			["root/lead/api-builder", "root/lead/api-builder/seed-worker"],
		);
	});

	void it("shows a stale state file's jobs as last known, never as running", () => {
		const { env, self, add } = tree();

		add("old-run", self, "running", 0);
		const [member] = memberJobs(env, self, { isProcessAlive: () => true });

		assert.match(member?.owner.lastKnown ?? "", /earlier run/);
	});

	void it("reports an unreadable own log as unavailable instead of throwing", () => {
		const dir = createTestDir();
		const folder = join(dir, "j-0001.log");

		mkdirSync(folder);
		const directory = jobLog({ ...job("j-0001", "running", 0), logPath: folder });

		assert.equal(directory.kind, "unavailable");

		const locked = join(dir, "j-0002.log");

		writeFileSync(locked, "secret\n");
		chmodSync(locked, 0o000);
		const unreadable = jobLog({ ...job("j-0002", "running", 0), logPath: locked });

		assert.equal(unreadable.kind, process.getuid?.() === 0 ? "lines" : "unavailable");
	});

	void it("reads a window of the log's end without its partial first line, and says earlier lines exist", () => {
		const dir = createTestDir();
		const path = join(dir, "j-0003.log");

		const lines = Array.from(
			{ length: 4000 },
			(_, index) => `line ${String(index).padStart(5, "0")} ${"x".repeat(20)}`,
		);

		writeFileSync(path, `${lines.join("\n")}\nunfinished`);
		const log = jobLog({ ...job("j-0003", "running", 0), logPath: path });

		assert.equal(log.kind, "lines");
		assert.equal(log.kind === "lines" && log.earlier, true);
		assert.match(log.kind === "lines" ? (log.lines[0] ?? "") : "", /^line \d{5} x{20}$/);
		assert.equal(log.kind === "lines" ? log.lines.at(-1) : "", "unfinished");
	});
});
