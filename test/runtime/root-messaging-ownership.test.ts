import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getSessionArtifactDir } from "../../src/artifact-storage.ts";
import { openParentInbox } from "../../src/runtime/parent-inbox.ts";
import { getStartedSubagentDetails } from "../../src/runtime/running-registry.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { openTreeDirectory, topLevelTreeJoined } from "../../src/runtime/tree-identity.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listClaimedLetters,
	listPendingLetters,
	writeLetter,
} from "../../src/session/inbox.ts";
import {
	memberIdForInbox,
	readMemberRecords,
	ROOT_MEMBER_ID,
	writeMemberRecord,
} from "../../src/session/tree-directory.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	extensionContext,
	ExtensionRecorder,
	it,
	sleep,
	toolContext,
} from "../support/index.ts";
import { exitedPid, loadChild, PAST_FORCED_EXIT_MS, textOf } from "../support/child-question.ts";
import { sessionShutdownEvent } from "../tools/extension-events.ts";

/**
 * One top-level session open in two processes at once (two `pi --session`
 * runs, or a resume while the first process lives): only the process that
 * owns the session's messages writes the root record, reads its inbox and
 * recovers the letters claimed there (review round 2 of ticket 12). Process A
 * is a real second Node process that binds the session and opens its tree as
 * a first launch does; process B is this test process.
 */

const REPOSITORY = join(import.meta.dirname, "..", "..");

const CWD = "/repo";

const FAST_POLL_MS = 20;

/** Several poll intervals: long enough for a receiver that started to show a letter. */
const SETTLE_MS = 400;

/** Bind the session and open its tree as a launch does, report, then stay alive until killed. */
const OWNER_SCRIPT = `
const [sessionFile, repository] = process.argv.slice(1);
const { SessionManager } = await import("@earendil-works/pi-coding-agent");
const { bindTopLevelTree, openTreeDirectory } = await import(repository + "/src/runtime/tree-identity.ts");
bindTopLevelTree({ cwd: "${CWD}", sessionManager: SessionManager.open(sessionFile) }, {});
process.stdout.write(JSON.stringify({ directory: openTreeDirectory({}) }) + "\\n");
setInterval(() => {}, 1 << 30);
`;

const owners: ChildProcess[] = [];

const stops: Array<() => void> = [];

let savedArtifactRoot: string | undefined;

function childEnv(): NodeJS.ProcessEnv {
	return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("PI_SUBAGENT_")));
}

async function startOwner(sessionFile: string): Promise<ChildProcess> {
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

/** This process opening the saved session, as a fresh Pi process does. */
function openHere(sessionFile: string, dir: string) {
	globalThis.piSubagentsParentInboxV1 = undefined;
	globalThis.piSubagentsTopLevelTreeV1 = undefined;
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
		async send(to: string): Promise<void> {
			const tool = recorder.tools.get("subagent_message");
			assert.ok(tool);
			await tool.execute("call", { to, message: "x" }, undefined, undefined, toolContext({ sessionManager, cwd: CWD }));
		},
	};
}

function rootRecord(tree: string) {
	return readMemberRecords(tree).find((record) => record.id === ROOT_MEMBER_ID);
}

/** A saved top-level session whose transcript records the launch of a scout, as a session to rejoin. */
function savedSessionWithScout() {
	savedArtifactRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
	process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
	const dir = createTestDir();
	const saved = SessionManager.create(CWD, dir);
	saved.appendMessage({ role: "user", content: "Launch a scout.", timestamp: Date.now() });
	const sessionFile = saved.getSessionFile() ?? "";
	const inbox = inboxPathForSession(sessionFile);
	const tree = join(getSessionArtifactDir(CWD, saved.getSessionId()), "tree");
	const childSession = join(createTestDir(), "c1.jsonl");
	const childInbox = inboxPathForSession(childSession);

	saved.appendMessage({
		role: "toolResult",
		toolCallId: "call-c1",
		toolName: "subagent",
		content: [{ type: "text", text: 'Sub-agent "scout" started.' }],
		// Pi stores the details as JSON.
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

/** The scout's tree record. */
function writeScoutRecord(tree: string, inbox: string, childInbox: string): void {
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

/** A note from the scout to the session, waiting in its inbox; its letter id. */
function noteFromScout(inbox: string, childInbox: string, body: string): string {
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

/** A note from the scout that the owner has claimed and still holds; its letter id. */
function claimedNoteFromScout(inbox: string, childInbox: string, body: string): string {
	const id = noteFromScout(inbox, childInbox, body);
	const pending = listPendingLetters(inbox).find((name) => name.includes(id));
	assert.ok(pending && claimLetter(inbox, pending));

	return id;
}

/** The tool's refusal in a process that does not own the session's messages. */
function ownedBy(pid: number | undefined): RegExp {
	return new RegExp(
		`^Error: Refused: another live process \\(pid ${pid}\\) has this session open and owns its messages; send from that process\\.$`,
	);
}

/** The process showed exactly these letters, in this order. */
function assertShown(recorder: ExtensionRecorder, letterIds: string[]): void {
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

	if (savedArtifactRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
	else process.env.PI_ARTIFACT_PROJECT_ROOT = savedArtifactRoot;
});

void describe("one top-level session in two processes (ADR 0006, Identity; ticket 12 review rounds 2 and 3)", () => {
	void it("leaves a live owner's messages alone, and takes the session over once the owner has crashed", async () => {
		const { dir, sessionFile, inbox, tree, childInbox } = savedSessionWithScout();
		const owner = await startOwner(sessionFile);
		assert.equal(rootRecord(tree)?.pid, owner.pid, "the first process owns the session");
		writeScoutRecord(tree, inbox, childInbox);
		const letterId = claimedNoteFromScout(inbox, childInbox, "src/db.ts changed");

		// A second process opens the same session while the owner lives, and launches a child there.
		const second = openHere(sessionFile, dir);
		assert.equal(openTreeDirectory({}), tree, "its children still belong to the session's tree");
		assert.equal(openParentInbox(sessionFile, {}), inbox);
		await sleep(SETTLE_MS);

		assert.equal(second.recorder.sentMessages.length, 0, "the owner's claimed letter is not shown twice");
		assert.deepEqual(
			listClaimedLetters(inbox).map((claimed) => claimed.id),
			[letterId],
		);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: owner.pid, state: "running" });
		await assert.rejects(second.send("scout"), ownedBy(owner.pid));
		second.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: owner.pid, state: "running" }, "a non-owner's quit");

		// The owner crashes: the next process to open the session takes it over and shows the letter once.
		owner.kill("SIGKILL");
		await once(owner, "exit");
		const third = openHere(sessionFile, dir);
		await sleep(SETTLE_MS);

		assertShown(third.recorder, [letterId]);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });
		third.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "exited" });
	});

	// Review round 3, R2-2: the process already open takes the session over by its next send, and becomes its member.
	void it("lets a process that has the session open take it over by a send once the owner has crashed", async () => {
		const { dir, sessionFile, inbox, tree, childInbox } = savedSessionWithScout();
		const owner = await startOwner(sessionFile);
		writeScoutRecord(tree, inbox, childInbox);
		const claimedId = claimedNoteFromScout(inbox, childInbox, "claimed by the owner");
		const second = openHere(sessionFile, dir);
		await sleep(SETTLE_MS);
		assert.equal(second.recorder.sentMessages.length, 0, "a non-owner shows nothing");

		owner.kill("SIGKILL");
		await once(owner, "exit");
		const queuedId = noteFromScout(inbox, childInbox, "queued before the send");
		await second.send("scout");

		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });
		assert.equal(topLevelTreeJoined(), true);
		const newId = noteFromScout(inbox, childInbox, "sent after the takeover");
		await sleep(SETTLE_MS);

		assertShown(second.recorder, [claimedId, queuedId, newId]);
		second.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "exited" });
	});

	void it("stops sending once another process holds the claim, and leaves that owner's record at its quit", async () => {
		const { dir, sessionFile, inbox, tree, childInbox } = savedSessionWithScout();
		writeScoutRecord(tree, inbox, childInbox);
		const first = openHere(sessionFile, dir);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });

		// The lock is deleted under the owner (a clean-up of the artifact folder), and another process claims the session.
		rmSync(join(tree, "root-owner.lock"), { recursive: true });
		const next = await startOwner(sessionFile);

		await assert.rejects(first.send("scout"), ownedBy(next.pid));
		first.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: next.pid, state: "running" });
	});

	// Review round 4, R3-1: the process that launched a child is not the only one that can answer it.
	void it("lets a child whose launcher has exited ask the session's current owner, which shows the question", async (t) => {
		// An ask-and-end arms the production forced exit (750 ms); it must not end this test process.
		const exit = t.mock.method(process, "exit", () => {});

		const { dir, sessionFile, inbox, tree } = savedSessionWithScout();

		const child = loadChild(t, {
			parentInbox: inbox,
			env: { PI_SUBAGENT_PARENT_PID: exitedPid(), PI_SUBAGENT_TREE_DIR: tree },
		});

		child.start();

		// This process opens the session and owns it; its receiver starts last (one per process).
		const owner = openHere(sessionFile, dir);
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });

		const result = await child.ask({});
		// Past the forced exit an ask-and-end would arm, and long enough for the receiver to show the question.
		await sleep(PAST_FORCED_EXIT_MS);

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
