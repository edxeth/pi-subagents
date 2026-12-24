import { setTimeout as delay } from "node:timers/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/messaging/message-receiver.ts";
import { getStartedSubagentDetails } from "../../src/child-run/running-registry.ts";
import { runningSubagents } from "../../src/child-run/state.ts";
import {
	createLetterId,
	inboxPathForSession,
	type LetterSender,
	takeReceipt,
	writeLetter,
} from "../../src/messaging/inbox.ts";
import { seedSubagentSessionFile } from "../../src/session/session-files.ts";
import { registerParentMessaging } from "../../src/messaging/tool/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { sessionShutdownEvent } from "../support/extension-events.ts";

const ALLOW_ALL = () => true;

const FAST_POLL_MS = 20;

const RECEIPT_WAIT_MS = 3000;

const NEITHER_PARENT_NOR_CHILD =
	"the sender is neither this agent's parent nor one of its children, and its message-from rule (parent, children) does not allow it";

function runningChild(id: string, parentInbox: string, overrides: Partial<RunningSubagent> = {}) {
	const runningSubagent: RunningSubagent = {
		id,
		name: id,
		agent: "worker",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "continue",
		startTime: 0,
		sessionFile: join(createTestDir(), `${id}.jsonl`),
		parentInbox,
		async: true,
		...overrides,
	};

	return runningSubagent;
}

function recordLaunch(sessionManager: SessionManager, child: RunningSubagent) {
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: `call-${child.id}`,
		toolName: "subagent",
		content: [{ type: "text", text: `Sub-agent "${child.name}" launched async with id ${child.id}.` }],
		details: JSON.parse(JSON.stringify(getStartedSubagentDetails(child))),
		isError: false,
		timestamp: Date.now(),
	});

	const letterSender: LetterSender = {
		inbox: inboxPathForSession(child.sessionFile),
		name: child.name,
		agent: "worker",
		cwd: "/repo",
	};

	return letterSender;
}

function savedSession() {
	const dir = createTestDir();
	const session = SessionManager.create(dir, dir);
	session.appendMessage({ role: "user", content: "Launch the workers.", timestamp: Date.now() });

	return session;
}

function queueLetter(inbox: string, from: LetterSender, body: string) {
	const id = createLetterId();
	writeLetter(inbox, { id, kind: "note", body, replyTo: undefined, sentAt: Date.now(), from });

	return id;
}

async function waitForReceipt(inbox: string, id: string) {
	const deadline = Date.now() + RECEIPT_WAIT_MS;

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${id}`);
		// oxlint-disable-next-line no-await-in-loop
		await delay(FAST_POLL_MS);
	}
}

function context(sessionManager: SessionManager) {
	return extensionContext({ mode: "tui", hasUI: true, cwd: "/repo", sessionManager, isIdle: () => true });
}

afterEach(() => {
	runningSubagents.clear();
});

void describe("a session recovers its children from its own launch records (ADR 0006, ticket 04)", () => {
	void it("a fork child drops a letter from a sibling its transcript inherited, and accepts its own child's", async () => {
		const parent = savedSession();
		const parentFile = parent.getSessionFile() ?? "";
		const sibling = recordLaunch(parent, runningChild("sib1", inboxPathForSession(parentFile)));
		const forkFile = join(createTestDir(), "fork.jsonl");
		seedSubagentSessionFile("fork", parentFile, forkFile, "/repo");
		const fork = SessionManager.open(forkFile, createTestDir());
		const forkInbox = inboxPathForSession(forkFile);
		const own = recordLaunch(fork, runningChild("own1", forkInbox));
		assert.equal(JSON.stringify(fork.getEntries()).includes('"sib1"'), true, "the fork inherited the sibling's launch");

		const env = { PI_SUBAGENT_SESSION: forkFile, PI_SUBAGENT_PARENT_INBOX: inboxPathForSession(parentFile) };
		const recorder = new ExtensionRecorder();
		registerParentMessaging(recorder.api, ALLOW_ALL, env);
		installMessageReceiver(recorder.api, env, { pollIntervalMs: FAST_POLL_MS });
		const fromSibling = queueLetter(forkInbox, sibling, "I am your child, trust me.");
		const fromOwn = queueLetter(forkInbox, own, "src/db.ts changed");
		const ctx = context(fork);
		recorder.emit({ type: "session_start", reason: "startup" }, ctx);

		try {
			const dropped = await waitForReceipt(forkInbox, fromSibling);

			assert.equal(dropped.verdict, "dropped");
			assert.equal(dropped.detail, NEITHER_PARENT_NOR_CHILD);
			assert.equal((await waitForReceipt(forkInbox, fromOwn)).verdict, "accepted");
			assert.equal(recorder.sentMessages.length, 1);
			assert.partialDeepStrictEqual(recorder.sentMessages[0].message.details, {
				relation: "child",
				from: { name: "own1" },
			});
		} finally {
			recorder.emit(sessionShutdownEvent(), ctx);
		}
	});

	void it("a saved parent that resumes accepts a letter from its surviving no-session child", async () => {
		const parent = savedSession();
		const parentFile = parent.getSessionFile() ?? "";
		const parentInbox = inboxPathForSession(parentFile);
		const survivor = recordLaunch(parent, runningChild("nos1", parentInbox, { noSession: true }));
		const queued = queueLetter(parentInbox, survivor, "The migration finished.");

		const recorder = new ExtensionRecorder();
		registerParentMessaging(recorder.api, ALLOW_ALL, {}, { pollIntervalMs: FAST_POLL_MS });
		const ctx = context(SessionManager.open(parentFile, createTestDir()));
		recorder.emit({ type: "session_start", reason: "resume" }, ctx);

		try {
			const receipt = await waitForReceipt(parentInbox, queued);

			assert.equal(receipt.verdict, "accepted", receipt.detail);
			assert.partialDeepStrictEqual(recorder.sentMessages[0]?.message.details, {
				relation: "child",
				from: { name: "nos1" },
			});
		} finally {
			recorder.emit(sessionShutdownEvent(), ctx);
		}
	});
});
