import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { getSessionArtifactDir } from "../../src/artifact-storage.ts";
import { openParentInbox } from "../../src/runtime/parent-inbox.ts";
import { getStartedSubagentDetails } from "../../src/runtime/running-registry.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { openTreeDirectory } from "../../src/runtime/tree-identity.ts";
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
	const [line]: unknown[] = await once(owner.stdout, "data");
	assert.match(String(line), /"directory":"\//, "the owner opened the tree");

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

afterEach(async () => {
	for (const stop of stops.splice(0)) stop();

	const running = owners.splice(0).filter((owner) => owner.exitCode === null && owner.signalCode === null);

	for (const owner of running) owner.kill("SIGKILL");
	await Promise.all(running.map((owner) => once(owner, "exit")));

	if (savedArtifactRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
	else process.env.PI_ARTIFACT_PROJECT_ROOT = savedArtifactRoot;
});

void describe("one top-level session in two processes (ADR 0006, Identity; ticket 12 review round 2)", () => {
	void it("leaves a live owner's messages alone, and takes the session over once the owner has crashed", async () => {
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

		// The owner launched a scout: its transcript records the launch, as a session to rejoin.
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

		const owner = await startOwner(sessionFile);
		assert.equal(rootRecord(tree)?.pid, owner.pid, "the first process owns the session");

		// The scout's tree record, and a letter from it that the owner has claimed and still holds.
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
		const letterId = createLetterId();

		writeLetter(inbox, {
			id: letterId,
			kind: "note",
			body: "src/db.ts changed",
			replyTo: undefined,
			sentAt: Date.now(),
			from: { inbox: childInbox, name: "scout", agent: "worker", cwd: CWD },
		});
		const [pending] = listPendingLetters(inbox);
		assert.ok(claimLetter(inbox, pending));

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
		await assert.rejects(
			second.send("scout"),
			new RegExp(
				`^Error: Refused: another live process \\(pid ${owner.pid}\\) has this session open and owns its messages; send from that process\\.$`,
			),
		);
		second.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: owner.pid, state: "running" }, "a non-owner's quit");

		// The owner crashes: the next process to open the session takes it over and shows the letter once.
		owner.kill("SIGKILL");
		await once(owner, "exit");
		const third = openHere(sessionFile, dir);
		await sleep(SETTLE_MS);

		assert.equal(third.recorder.sentMessages.length, 1);
		assert.partialDeepStrictEqual(third.recorder.sentMessages[0]?.message.details, { letterId });
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "running" });
		third.stop();
		assert.partialDeepStrictEqual(rootRecord(tree), { pid: process.pid, state: "exited" });
	});
});
