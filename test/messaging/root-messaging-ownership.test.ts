import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getSessionCacheDir } from "../../src/cache-paths.ts";
import { openParentInbox } from "../../src/messaging/parent-inbox.ts";
import { getStartedSubagentDetails } from "../../src/child-run/running-registry.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import { openTreeDirectory, topLevelTreeJoined } from "../../src/messaging/tree/tree-identity.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listClaimedLetters,
	listPendingLetters,
	writeLetter,
} from "../../src/messaging/inbox.ts";
import {
	memberIdForInbox,
	readMemberRecords,
	ROOT_MEMBER_ID,
	writeMemberRecord,
} from "../../src/messaging/tree/tree-directory.ts";
import { registerParentMessaging } from "../../src/messaging/tool/parent-messaging.ts";
import type { TestContext } from "node:test";
import { afterEach, assert, createTestDir, describe, it, waitUntil } from "../support/index.ts";
import { envWithoutSubagentIdentity } from "../support/env.ts";
import { extensionContext, toolContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { drive, exitedPid, loadChild, PAST_FORCED_EXIT_MS, textOf } from "../support/child-question.ts";
import { sessionShutdownEvent } from "../support/extension-events.ts";
import { resetRuntimeSlots } from "../support/runtime-slots.ts";

const REPOSITORY = join(import.meta.dirname, "..", "..");

const CWD = "/repo";

const FAST_POLL_MS = 20;

const SHOWN_WITHIN_MS = 5000;

const OWNER_SCRIPT = `
const [sessionFile, repository] = process.argv.slice(1);
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { bindTopLevelTree, openTreeDirectory } = await import(repository + "/src/messaging/tree/tree-identity.ts");
bindTopLevelTree({ cwd: "${CWD}", sessionManager: SessionManager.open(sessionFile) }, {});
process.stdout.write(JSON.stringify({ directory: openTreeDirectory({}) }) + "\\n");
setInterval(() => {}, 1 << 30);
`;

const owners: ChildProcess[] = [];

const stops: Array<() => void> = [];

function childEnv() {
	return envWithoutSubagentIdentity();
}

async function startOwner(sessionFile: string) {
	const owner = spawn(process.execPath, ["--input-type=module", "-e", OWNER_SCRIPT, sessionFile, REPOSITORY], {
		cwd: REPOSITORY,
		env: childEnv(),
		stdio: ["ignore", "pipe", "inherit"],
	});

	owners.push(owner);
	assert.ok(owner.stdout);

	const line = await Promise.race([
		once(owner.stdout, "data").then(([chunk]: unknown[]) => String(chunk)),
		once(owner, "exit").then(() => "exited without opening the tree"),
	]);

	assert.match(line, /"directory":"\//, "the owner opened the tree");

	return owner;
}

function openHere(sessionFile: string, dir: string) {
	resetRuntimeSlots("parentInbox");
	resetRuntimeSlots("topLevelTree");
	runningSubagents.clear();
	const recorder = new ExtensionRecorder();
	registerParentMessaging(recorder.api, () => true, {}, { pollIntervalMs: FAST_POLL_MS });
	const sessionManager = SessionManager.open(sessionFile, dir);
	const ctx = extensionContext({ mode: "tui", hasUI: true, cwd: CWD, sessionManager, isIdle: () => true });
	recorder.emit({ type: "session_start", reason: "resume" }, ctx);
	let stopped = false;

	const stop = () => {
		if (stopped) return;
		stopped = true;
		recorder.emit({ ...sessionShutdownEvent(), reason: "quit" }, ctx);
	};

	stops.push(stop);

	return {
		recorder,
		stop,
		async send(to: string) {
			const tool = recorder.tools.get("subagent_message");
			assert.ok(tool);
			await tool.execute("call", { to, message: "x" }, undefined, undefined, toolContext({ sessionManager, cwd: CWD }));
		},
	};
}

async function pollOnce(t: TestContext) {
	t.mock.timers.tick(FAST_POLL_MS);
	await new Promise((resolve) => setImmediate(resolve));
}

async function waitShown(t: TestContext, recorder: ExtensionRecorder, count: number) {
	await waitUntil(
		() => {
			t.mock.timers.tick(FAST_POLL_MS);

			return recorder.sentMessages.length >= count;
		},
		`${count} shown letters`,
		SHOWN_WITHIN_MS,
	);
}

function rootRecord(tree: string) {
	return readMemberRecords(tree).find((record) => record.id === ROOT_MEMBER_ID);
}

function savedSessionWithScout() {
	process.env.PI_SUBAGENT_CACHE_DIR = createTestDir();
	const dir = createTestDir();
	const saved = SessionManager.create(CWD, dir);
	saved.appendMessage({ role: "user", content: "Launch a scout.", timestamp: Date.now() });
	const sessionFile = saved.getSessionFile() ?? "";
	const inbox = inboxPathForSession(sessionFile);
	const tree = join(getSessionCacheDir(CWD, saved.getSessionId()), "tree");
	const childSession = join(createTestDir(), "c1.jsonl");
	const childInbox = inboxPathForSession(childSession);

	saved.appendMessage({
		role: "toolResult",
		toolCallId: "call-c1",
		toolName: "subagent",
		content: [{ type: "text", text: 'Sub-agent "scout" started.' }],
		details: JSON.parse(
			JSON.stringify(
				getStartedSubagentDetails({
					id: "c1",
					name: "scout",
					agent: "worker",
					task: "t",
					mode: "background",
					executionState: "running",
					deliveryState: "detached",
					parentClosePolicy: "continue",
					startTime: 0,
					sessionFile: childSession,
					parentInbox: inbox,
				}),
			),
		),
		isError: false,
		timestamp: Date.now(),
	});

	return { dir, sessionFile, inbox, tree, childInbox };
}

function writeScoutRecord(tree: string, inbox: string, childInbox: string) {
	writeMemberRecord(tree, {
		id: memberIdForInbox(childInbox),
		name: "scout",
		agent: "worker",
		inbox: childInbox,
		parentInbox: inbox,
		sessionFile: undefined,
		cwd: CWD,
		messageTo: "parent, children",
		messageFrom: "parent, children",
		state: "running",
		pid: process.pid,
		updatedAt: Date.now(),
	});
}

function noteFromScout(inbox: string, childInbox: string, body: string) {
	const id = createLetterId();

	writeLetter(inbox, {
		id,
		kind: "note",
		body,
		replyTo: undefined,
		sentAt: Date.now(),
		from: { inbox: childInbox, name: "scout", agent: "worker", cwd: CWD },
	});

	return id;
}

function claimedNoteFromScout(inbox: string, childInbox: string, body: string) {
	const id = noteFromScout(inbox, childInbox, body);
	const pending = listPendingLetters(inbox).find((name) => name.includes(id));
	assert.ok(pending && claimLetter(inbox, pending));

	return id;
}

function ownedBy(pid: number | undefined) {
	return new RegExp(
		`^Error: Refused: another live process \\(pid ${pid}\\) has this session open and owns its messages; send from that process\\.$`,
	);
}

function assertShown(recorder: ExtensionRecorder, letterIds: string[]) {
	assert.equal(recorder.sentMessages.length, letterIds.length);
	assert.partialDeepStrictEqual(
		recorder.sentMessages.map((sent) => sent.message.details),
		letterIds.map((letterId) => ({ letterId })),
	);
}

afterEach(async () => {
	for (const stop of stops.splice(0)) stop();

	const running = owners.splice(0).filter((owner) => owner.exitCode === null && owner.signalCode === null);

	for (const owner of running) owner.kill("SIGKILL");
	await Promise.all(running.map((owner) => once(owner, "exit")));
});

void describe("one top-level session in two processes (ADR 0006, Identity; ticket 12 review rounds 2 and 3)", () => {
	void it("leaves a live owner's messages alone, and takes the session over once the owner has crashed", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { dir, sessionFile, inbox, tree, childInbox } = savedSessionWithScout();
		const owner = await startOwner(sessionFile);
		assert.equal(rootRecord(tree)?.pid, owner.pid, "the first process owns the session");
		writeScoutRecord(tree, inbox, childInbox);
		const letterId = claimedNoteFromScout(inbox, childInbox, "src/db.ts changed");

		const second = openHere(sessionFile, dir);
		assert.equal(openTreeDirectory({}), tree, "its children still belong to the session's tree");
		assert.equal(openParentInbox(sessionFile, {}), inbox);
		await pollOnce(t);

		assert.equal(second.recorder.sentMessages.length, 0, "the owner's claimed letter is not shown twice");
		assert.deepEqual(
			listClaimedLetters(inbox).map((claimed) => claimed.id),
			[letterId],
		);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: owner.pid, state: "running" });
		await assert.rejects(second.send("scout"), ownedBy(owner.pid));
		second.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: owner.pid, state: "running" }, "a non-owner's quit");

		owner.kill("SIGKILL");
		await once(owner, "exit");
		const third = openHere(sessionFile, dir);
		await waitShown(t, third.recorder, 1);

		assertShown(third.recorder, [letterId]);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });
		third.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "exited" });
	});

	void it("lets a process that has the session open take it over by a send once the owner has crashed", async (t) => {
		t.mock.timers.enable({ apis: ["setInterval"] });
		const { dir, sessionFile, inbox, tree, childInbox } = savedSessionWithScout();
		const owner = await startOwner(sessionFile);
		writeScoutRecord(tree, inbox, childInbox);
		const claimedId = claimedNoteFromScout(inbox, childInbox, "claimed by the owner");
		const second = openHere(sessionFile, dir);
		await pollOnce(t);
		assert.equal(second.recorder.sentMessages.length, 0, "a non-owner shows nothing");

		owner.kill("SIGKILL");
		await once(owner, "exit");
		const queuedId = noteFromScout(inbox, childInbox, "queued before the send");
		await second.send("scout");

		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });
		assert.equal(topLevelTreeJoined(), true);
		const newId = noteFromScout(inbox, childInbox, "sent after the takeover");
		await waitShown(t, second.recorder, 3);

		assertShown(second.recorder, [claimedId, queuedId, newId]);
		second.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "exited" });
	});

	void it("stops sending once another process holds the claim, and leaves that owner's record at its quit", async () => {
		const { dir, sessionFile, inbox, tree, childInbox } = savedSessionWithScout();
		writeScoutRecord(tree, inbox, childInbox);
		const first = openHere(sessionFile, dir);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });

		rmSync(join(tree, "root-owner.lock"), { recursive: true });
		const next = await startOwner(sessionFile);

		await assert.rejects(first.send("scout"), ownedBy(next.pid));
		first.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: next.pid, state: "running" });
	});

	void it("lets a child whose launcher has exited ask the session's current owner, which shows the question", async (t) => {
		t.mock.timers.enable({ apis: ["setTimeout"] });
		const exit = t.mock.fn<(code: number) => void>();

		const { dir, sessionFile, inbox, tree } = savedSessionWithScout();

		const child = loadChild(t, {
			exit,
			parentInbox: inbox,
			env: { PI_SUBAGENT_PARENT_PID: exitedPid(), PI_SUBAGENT_TREE_DIR: tree },
		});

		child.start();

		const owner = openHere(sessionFile, dir);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });

		const result = await drive(t, child.ask({}));
		t.mock.timers.tick(PAST_FORCED_EXIT_MS);

		assert.match(textOf(result), /^Accepted by parent .*Your question is open/s);
		assert.equal(result.terminate, undefined);

		assert.partialDeepStrictEqual(
			owner.recorder.sentMessages.map((sent) => sent.message.details),
			[{ kind: "question" }],
		);
		assert.equal(owner.recorder.sentMessages.length, 1);
		assert.equal(exit.mock.callCount(), 0, "no forced exit");
	});
});
