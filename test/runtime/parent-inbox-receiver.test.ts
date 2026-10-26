import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { sendLetter } from "../../src/runtime/message-sender.ts";
import { openParentInbox } from "../../src/runtime/parent-inbox.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import { inboxPathForSession, type LetterSender, listPendingLetters } from "../../src/session/inbox.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import {
	afterEach,
	assert,
	createTestDir,
	describe,
	extensionContext,
	ExtensionRecorder,
	it,
	sleep,
} from "../support/index.ts";
import { sessionShutdownEvent, sessionStartEvent, toolExecutionEndEvent } from "../tools/extension-events.ts";

/** The text of a custom message's content, which Pi allows as a string or text blocks. */
function textOf(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

const ALLOW_ALL = () => true;

const FAST_POLL_MS = 20;

/** A running child of the parent under test, with the inbox it sends from. */
function addRunningChild(id: string, name: string, overrides: Partial<RunningSubagent> = {}): LetterSender {
	const sessionFile = join(createTestDir(), `${id}.jsonl`);
	runningSubagents.set(id, {
		id,
		name,
		agent: "worker",
		task: "t",
		mode: "background",
		executionState: "running",
		deliveryState: "detached",
		parentClosePolicy: "terminate",
		startTime: 0,
		sessionFile,
		...overrides,
	});

	return { inbox: inboxPathForSession(sessionFile), name, agent: "worker", cwd: "/repo" };
}

interface ParentHarness {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	/** What Pi reports as the parent's session file. */
	sessionFile: string | undefined;
	setIdle(idle: boolean): void;
	start(reason?: "startup" | "reload"): void;
	stop(reason?: "quit" | "reload"): void;
	/** Give a child this parent's inbox, as a launch does. */
	launch(): string;
}

function parentHarness(options: { sessionFile?: boolean; mode?: ExtensionContext["mode"] } = {}): ParentHarness {
	const recorder = new ExtensionRecorder();
	registerParentMessaging(recorder.api, ALLOW_ALL, {}, { pollIntervalMs: FAST_POLL_MS });
	const dir = createTestDir();
	const sessionManager = options.sessionFile === false ? SessionManager.inMemory() : SessionManager.create(dir, dir);
	const sessionFile = sessionManager.getSessionFile();
	let idle = true;
	const mode = options.mode ?? "tui";
	const ctx = extensionContext({ mode, hasUI: mode === "tui", cwd: "/repo", sessionManager, isIdle: () => idle });

	return {
		recorder,
		ctx,
		sessionFile,
		setIdle: (value) => {
			idle = value;
		},
		start: (reason = "startup") => recorder.emit({ type: "session_start", reason }, ctx),
		stop: (reason = "quit") => recorder.emit({ ...sessionShutdownEvent(), reason }, ctx),
		launch: () => openParentInbox(sessionFile, {}),
	};
}

function send(parentInbox: string, from: LetterSender, kind: "note" | "request" = "note", body = "src/db.ts changed") {
	return sendLetter({ label: "parent", inbox: parentInbox }, from, { kind, body, replyTo: undefined });
}

afterEach(() => {
	runningSubagents.clear();
});

void describe("a parent receives its children's messages (ADR 0006, ticket 04)", () => {
	void it("starts reading its inbox at its first launch, not before", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = inboxPathForSession(p.sessionFile ?? "");
			assert.equal(existsSync(inbox), false, "a session that launched nothing watches no folder");
			assert.equal(p.launch(), inbox);
			assert.equal(existsSync(inbox), true);

			const receipt = await send(inbox, addRunningChild("c1", "scout"));

			assert.equal(receipt.verdict, "accepted");
			assert.equal(p.recorder.sentMessages.length, 1);
			const [{ message, options }] = p.recorder.sentMessages;
			assert.deepEqual(options, { triggerTurn: false });
			assert.deepEqual(message.details, {
				letterId: receipt.messageId,
				kind: "note",
				relation: "child",
				from: { name: "scout", agent: "worker" },
				replyTo: undefined,
			});
			assert.match(textOf(message.content), /^Message m-[0-9a-f]{8} from your child scout \(worker\) · note\n/);
		} finally {
			p.stop();
		}
	});

	void it("tells the child its parent's state: idle, inside a named tool, or waiting for this child's result", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");

			assert.match((await send(inbox, scout)).text, /^Accepted by parent \(idle; it reads this at its next turn\)\./);

			// Each letter has its own text: the same text from the same sender within 10 s is a duplicate (ticket 06).
			const wake = await send(inbox, scout, "request", "Review src/db.ts now.");
			assert.match(wake.text, /^Accepted by parent \(idle; this request starts a turn\)\./);
			assert.deepEqual(p.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });

			p.setIdle(false);
			p.recorder.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} }, p.ctx);
			assert.match(
				(await send(inbox, scout, "note", "Tests pass on src/db.ts.")).text,
				/^Accepted by parent \(running bash for \d+s\)\./,
			);
			assert.deepEqual(p.recorder.sentMessages[2].options, { deliverAs: "steer", triggerTurn: true });
			p.recorder.emit(toolExecutionEndEvent("t1", "bash", { content: [] }), p.ctx);

			// A sync launch or subagent_wait owns the result: the parent reads the letter after the child's result.
			p.recorder.emit({ type: "tool_execution_start", toolCallId: "t2", toolName: "subagent", args: {} }, p.ctx);
			const awaited = addRunningChild("c2", "fixer", { resultOwner: { kind: "wait", ownerId: "wait:1" } });
			const receipt = await send(inbox, awaited);

			assert.equal(
				receipt.text,
				`Accepted by parent (waiting for your result; your parent reads this after you finish). Message id: ${receipt.messageId}.`,
			);
			assert.deepEqual(p.recorder.sentMessages[3].options, { deliverAs: "steer", triggerTurn: true });
			assert.match(
				(await send(inbox, scout, "note", "src/api.ts changed")).text,
				/^Accepted by parent \(running subagent for \d+s\)\./,
				"a wait for another child is a named tool to this one",
			);
		} finally {
			p.stop();
		}
	});

	void it("drops a letter from anyone who is not its child", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const stranger = { inbox: "/s/other.jsonl.inbox", name: "w9", agent: "worker", cwd: "/" };
			const receipt = await send(inbox, stranger);

			assert.equal(
				receipt.text,
				"Dropped by parent: the sender is neither this agent's parent nor one of its children, and its message-from rule (parent, children) does not allow it.",
			);
			assert.equal(p.recorder.sentMessages.length, 0);
		} finally {
			p.stop();
		}
	});

	void it("keeps one consumer across /reload and never calls the runtime it replaced", async () => {
		const before = parentHarness();
		before.start();
		const inbox = before.launch();
		before.stop("reload");
		const after = parentHarness();
		// The reloaded runtime reads the same session; no new launch is needed to restart the receiver.
		const ctx = { ...after.ctx, sessionManager: before.ctx.sessionManager };
		after.recorder.emit({ type: "session_start", reason: "reload" }, ctx);

		try {
			const receipt = await send(inbox, addRunningChild("c1", "scout"));

			assert.equal(receipt.verdict, "accepted");
			assert.equal(before.recorder.sentMessages.length, 0, "the replaced runtime is never called");
			assert.equal(after.recorder.sentMessages.length, 1);
			await sleep(FAST_POLL_MS * 3);
			assert.equal(after.recorder.sentMessages.length, 1, "one consumer shows each letter once");
		} finally {
			after.recorder.emit(sessionShutdownEvent(), ctx);
		}
	});

	void it("gives a session without a session file a private temporary inbox, removed when the process quits", async () => {
		const p = parentHarness({ sessionFile: false });
		p.start();
		const inbox = p.launch();

		try {
			assert.ok(inbox.startsWith(join(tmpdir(), "pi-subagents-inbox-")), inbox);
			assert.equal(statSync(inbox).mode & 0o777, 0o700);
			assert.equal((await send(inbox, addRunningChild("c1", "scout"))).verdict, "accepted");
			assert.equal(p.recorder.sentMessages.length, 1);

			p.stop("reload");
			assert.equal(existsSync(inbox), true, "children launched before a reload still write to it");
			p.start("reload");
			assert.equal(p.launch(), inbox);
		} finally {
			p.stop("quit");
		}

		assert.equal(existsSync(inbox), false);
	});

	void it("starts no second consumer in a subagent, whose own receiver reads its inbox", async () => {
		const childSession = join(createTestDir(), "mid.jsonl");
		const recorder = new ExtensionRecorder();
		const env = { PI_SUBAGENT_SESSION: childSession };
		registerParentMessaging(recorder.api, ALLOW_ALL, env, { pollIntervalMs: FAST_POLL_MS });
		const ctx = extensionContext({ mode: "print", hasUI: false, cwd: "/repo" });
		recorder.emit(sessionStartEvent(), ctx);

		try {
			const inbox = openParentInbox(undefined, env);
			assert.equal(inbox, inboxPathForSession(childSession));
			assert.equal((await send(inbox, addRunningChild("c1", "scout"))).verdict, "queued");
			assert.equal(listPendingLetters(inbox).length, 1);
			assert.equal(recorder.sentMessages.length, 0);
		} finally {
			recorder.emit(sessionShutdownEvent(), ctx);
		}
	});
});
