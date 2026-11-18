import { join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { getStartedSubagentDetails } from "../../src/runtime/running-registry.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import {
	createLetterId,
	inboxPathForSession,
	type LetterSender,
	type Receipt,
	takeReceipt,
	writeLetter,
} from "../../src/session/inbox.ts";
import { seedSubagentSessionFile } from "../../src/session/session-files.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, sleep } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { sessionShutdownEvent } from "../tools/extension-events.ts";

/**
 * A session that runs again with empty running and result caches (a resumed
 * parent, a fork child) knows its children only from its own launch records
 * (ADR 0006, "Trust boundary"). These tests write those records with the
 * runtime's real producer, `getStartedSubagentDetails`, and the fork child's
 * transcript with the real fork seeder.
 */

const ALLOW_ALL = () => true;

const FAST_POLL_MS = 20;

/** Ample for a receiver that polls every FAST_POLL_MS. */
const RECEIPT_WAIT_MS = 3000;

const NEITHER_PARENT_NOR_CHILD =
	"the sender is neither this agent's parent nor one of its children, and its message-from rule (parent, children) does not allow it";

/** A child as a launch registers it; `parentInbox` is the inbox the launching session passed. */
function runningChild(id: string, parentInbox: string, overrides: Partial<RunningSubagent> = {}): RunningSubagent {
	return {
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
}

/** Record a launch the way the `subagent` tool does, and return the inbox the child sends from. */
function recordLaunch(sessionManager: SessionManager, child: RunningSubagent): LetterSender {
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: `call-${child.id}`,
		toolName: "subagent",
		content: [{ type: "text", text: `Sub-agent "${child.name}" launched async with id ${child.id}.` }],
		// Pi stores the details as JSON.
		details: JSON.parse(JSON.stringify(getStartedSubagentDetails(child))),
		isError: false,
		timestamp: Date.now(),
	});

	return { inbox: inboxPathForSession(child.sessionFile), name: child.name, agent: "worker", cwd: "/repo" };
}

/** A session file holding a conversation, so Pi writes it. */
function savedSession(): SessionManager {
	const dir = createTestDir();
	const session = SessionManager.create(dir, dir);
	session.appendMessage({ role: "user", content: "Launch the workers.", timestamp: Date.now() });

	return session;
}

function queueLetter(inbox: string, from: LetterSender, body: string): string {
	const id = createLetterId();
	writeLetter(inbox, { id, kind: "note", body, replyTo: undefined, sentAt: Date.now(), from });

	return id;
}

async function waitForReceipt(inbox: string, id: string): Promise<Receipt> {
	const deadline = Date.now() + RECEIPT_WAIT_MS;

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${id}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(FAST_POLL_MS);
	}
}

function context(sessionManager: SessionManager): ExtensionContext {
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

		// The fork child's process: the main extension publishes the family, the child graph reads the inbox.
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
		// A no-session child has no resumable session file, but its inbox sits beside the path its launch named.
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
