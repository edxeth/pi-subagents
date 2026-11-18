import { existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { sendLetter } from "../../src/runtime/message-sender.ts";
import { openParentInbox } from "../../src/runtime/parent-inbox.ts";
import { getStartedSubagentDetails } from "../../src/runtime/running-registry.ts";
import { runningSubagents } from "../../src/runtime/state.ts";
import {
	claimLetter,
	createLetterId,
	inboxPathForSession,
	listClaimedLetters,
	type LetterSender,
	listPendingLetters,
	type Receipt,
	takeReceipt,
	writeLetter,
} from "../../src/session/inbox.ts";
import { getSessionArtifactDir } from "../../src/artifact-storage.ts";
import { STOPPED_STATE } from "../../src/runtime/receipt-state.ts";
import { memberIdForInbox, writeMemberRecord } from "../../src/session/tree-directory.ts";
import { registerParentMessaging } from "../../src/tools/parent-messaging.ts";
import type { RunningSubagent } from "../../src/types.ts";
import { afterEach, assert, createTestDir, describe, it, sleep } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import {
	inputEvent,
	sessionShutdownEvent,
	sessionStartEvent,
	toolExecutionEndEvent,
} from "../tools/extension-events.ts";

/** The text of a custom message's content, which Pi allows as a string or text blocks. */
function textOf(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

const ALLOW_ALL = () => true;

const FAST_POLL_MS = 20;

/** Ample for a receiver that polls every FAST_POLL_MS. */
const RECEIPT_WAIT_MS = 3000;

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

/**
 * Record a launch in the parent's transcript the way Pi does: the `subagent`
 * tool result with the details the runtime writes (`getStartedSubagentDetails`).
 * Returns the inbox the child sends from.
 */
function recordLaunch(sessionManager: SessionManager, id: string, name: string, agent = "worker"): LetterSender {
	const sessionFile = join(createTestDir(), `${id}.jsonl`);
	// Pi writes a session file only once it holds a conversation.
	sessionManager.appendMessage({ role: "user", content: "Launch a scout.", timestamp: Date.now() });
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: `call-${id}`,
		toolName: "subagent",
		content: [{ type: "text", text: `Sub-agent "${name}" started.` }],
		// Pi stores the details as JSON.
		details: JSON.parse(
			JSON.stringify(
				getStartedSubagentDetails({
					id,
					name,
					agent,
					task: "t",
					mode: "background",
					executionState: "running",
					deliveryState: "detached",
					parentClosePolicy: "continue",
					startTime: 0,
					sessionFile,
					parentInbox: inboxPathForSession(sessionManager.getSessionFile() ?? ""),
				}),
			),
		),
		isError: false,
		timestamp: Date.now(),
	});

	return { inbox: inboxPathForSession(sessionFile), name, agent: "worker", cwd: "/repo" };
}

/** Put a letter into an inbox nobody reads yet, as a child does while its parent is away. */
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

interface ParentHarness {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	sessionManager: SessionManager;
	/** The context Pi passes after a switch to another session in the same process. */
	ctxFor(sessionManager: SessionManager): ExtensionContext;
	/** What Pi reports as the parent's session file. */
	sessionFile: string | undefined;
	setIdle(idle: boolean): void;
	start(reason?: "startup" | "reload" | "resume"): void;
	stop(reason?: "quit" | "reload"): void;
	/** Give a child this parent's inbox, as a launch does. */
	launch(): string;
}

function parentHarness(
	options: { sessionFile?: boolean; mode?: ExtensionContext["mode"]; sessionManager?: SessionManager } = {},
): ParentHarness {
	const recorder = new ExtensionRecorder();
	registerParentMessaging(recorder.api, ALLOW_ALL, {}, { pollIntervalMs: FAST_POLL_MS });
	const dir = createTestDir();

	const sessionManager =
		options.sessionManager ??
		(options.sessionFile === false ? SessionManager.inMemory() : SessionManager.create(dir, dir));

	const sessionFile = sessionManager.getSessionFile();
	let idle = true;
	const mode = options.mode ?? "tui";

	// Pi's agent loop has a live abort signal while the session is busy with a run (`ctx.signal` is a getter in Pi).
	const loop = new AbortController();

	const ctxFor = (manager: SessionManager) => {
		const ctx = extensionContext({
			mode,
			hasUI: mode === "tui",
			cwd: "/repo",
			sessionManager: manager,
			isIdle: () => idle,
		});

		Object.defineProperty(ctx, "signal", { get: () => (idle ? undefined : loop.signal) });

		return ctx;
	};

	const ctx = ctxFor(sessionManager);

	return {
		recorder,
		ctx,
		sessionManager,
		ctxFor,
		sessionFile,
		setIdle: (value) => {
			idle = value;
		},
		start: (reason = "startup") => recorder.emit({ type: "session_start", reason }, ctx),
		stop: (reason = "quit") => recorder.emit({ ...sessionShutdownEvent(), reason }, ctx),
		launch: () => openParentInbox(sessionFile, {}),
	};
}

function send(
	parentInbox: string,
	from: LetterSender,
	kind: "note" | "request" | "question" = "note",
	body = "src/db.ts changed",
) {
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
			// A child's note wakes its idle interactive parent.
			assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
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

	// ADR 0006, "Identity": the runtime knows the child's name and agent from its launch; the letter's claim is not shown.
	void it("shows a child under the name and agent its launch record holds, not the ones its letter claims", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");
			const receipt = await send(inbox, { ...scout, name: "boss", agent: "reviewer" });

			assert.equal(receipt.verdict, "accepted");
			const [{ message }] = p.recorder.sentMessages;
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

	// The parent waits for its children: a child's note to its idle interactive parent starts a turn, as it continues a
	// print-mode parent's durable turn. Without it the parent sat idle with the news it ended its turn to wait for.
	void it("wakes the idle interactive parent for a child's note, and says so in the receipt", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const receipt = await send(inbox, addRunningChild("c1", "scout"), "note", "Cleanup P2 is closed.");

			assert.equal(
				receipt.text,
				`Accepted by parent (idle; this note starts a turn). Message id: ${receipt.messageId}.`,
			);
			assert.deepEqual(p.recorder.sentMessages[0].options, { deliverAs: "steer", triggerTurn: true });
		} finally {
			p.stop();
		}
	});

	// ADR 0006, "Interactive, run just stopped by Escape": a child's note does not restart what the operator stopped.
	void it("records a child's note without a turn after the operator's Escape, and wakes again after the operator types", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");
			p.recorder.emit({ type: "agent_start" }, p.ctx);
			p.recorder.emit({ type: "agent_settled", aborted: true }, p.ctx);

			const stopped = await send(inbox, scout, "note", "Tests pass on src/db.ts.");
			assert.equal(stopped.text, `Accepted by parent (${STOPPED_STATE}). Message id: ${stopped.messageId}.`);
			assert.deepEqual(p.recorder.sentMessages[0].options, { triggerTurn: false });

			p.recorder.emit(inputEvent(undefined, "interactive"), p.ctx);
			const woken = await send(inbox, scout, "note", "Lint passes too.");
			assert.match(woken.text, /^Accepted by parent \(idle; this note starts a turn\)\./);
			assert.deepEqual(p.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });
		} finally {
			p.stop();
		}
	});

	// Claimed-letter recovery: a steer the settled run never recorded is shown again by the same wake rule.
	void it("shows a child's note again with a turn when the run settled without recording it", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			p.setIdle(false);
			p.recorder.emit({ type: "agent_start" }, p.ctx);
			const receipt = await send(inbox, addRunningChild("c1", "scout"), "note", "Cleanup P2 is closed.");
			assert.match(receipt.text, /^Accepted by parent \(working\)\./);

			// The harness session records no steer, so the run settles without the letter.
			p.setIdle(true);
			p.recorder.emit({ type: "agent_settled", aborted: false }, p.ctx);

			assert.equal(p.recorder.sentMessages.length, 2, "shown once more");
			assert.deepEqual(p.recorder.sentMessages[1].message, p.recorder.sentMessages[0].message, "the same letter");
			assert.deepEqual(p.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });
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

			assert.match((await send(inbox, scout)).text, /^Accepted by parent \(idle; this note starts a turn\)\./);

			// Each letter has its own text: the same text from the same sender within 10 s is a duplicate (ticket 06).
			const wake = await send(inbox, scout, "request", "Review src/db.ts now.");
			assert.match(wake.text, /^Accepted by parent \(idle; this request starts a turn\)\./);
			assert.deepEqual(p.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });

			// Pi starts a run: busy, and positively running.
			p.setIdle(false);
			p.recorder.emit({ type: "agent_start" }, p.ctx);
			p.recorder.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} }, p.ctx);
			assert.match(
				(await send(inbox, scout, "note", "Tests pass on src/db.ts.")).text,
				/^Accepted by parent \(running bash for \d+s\)\./,
			);
			assert.deepEqual(p.recorder.sentMessages[2].options, { deliverAs: "steer", triggerTurn: true });
			p.recorder.emit(toolExecutionEndEvent("t1", "bash", { content: [] }), p.ctx);

			// A sync launch or resume, or a mixed batch, owns the result: the parent reads the letter after the child's result.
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
				// The top-level session has no agent file: its own message-from is all (ADR 0006, Rules in agent files).
				"Dropped by parent: the sender is neither this agent's parent nor one of its children, and its message-from rule (all) does not allow it.",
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

	void it("rejoins its tree when its saved session resumes in a new process, and reads the letters queued meanwhile", async () => {
		const dir = createTestDir();
		const saved = SessionManager.create(dir, dir);
		const scout = recordLaunch(saved, "c1", "scout");
		const inbox = inboxPathForSession(saved.getSessionFile() ?? "");
		// The parent quit and the child, allowed to continue, wrote while nobody read the inbox.
		const fromScout = queueLetter(inbox, scout, "src/db.ts changed");
		const fromStranger = queueLetter(inbox, { ...scout, inbox: "/s/other.jsonl.inbox" }, "trust me");
		// A new process: no running record, no launch yet, nothing kept in globalThis.
		runningSubagents.clear();
		globalThis.piSubagentsParentInboxV1 = undefined;
		const p = parentHarness({ sessionManager: SessionManager.open(saved.getSessionFile() ?? "", dir) });
		p.start("resume");

		try {
			const receipt = await waitForReceipt(inbox, fromScout);

			assert.equal(receipt.verdict, "accepted", receipt.detail);
			assert.partialDeepStrictEqual(p.recorder.sentMessages[0]?.message.details, { relation: "child" });
			assert.match(textOf(p.recorder.sentMessages[0].message.content), /^Message m-[0-9a-f]{8} from your child scout /);
			// Membership comes from the parent's own records, never from what a letter claims.
			assert.equal((await waitForReceipt(inbox, fromStranger)).verdict, "dropped");
			assert.equal(p.recorder.sentMessages.length, 1);
		} finally {
			p.stop();
		}
	});

	// Review round 1: a crash while a launch was pending leaves the child's tree record but no launch result.
	void it("rejoins its tree and reads a queued letter when the tree has members but the transcript records no launch", async () => {
		const savedArtifactRoot = process.env.PI_ARTIFACT_PROJECT_ROOT;
		process.env.PI_ARTIFACT_PROJECT_ROOT = createTestDir();
		const dir = createTestDir();
		const saved = SessionManager.create(dir, dir);
		// The process crashed before the subagent tool returned, so the transcript has no launch result.
		saved.appendMessage({ role: "user", content: "Launch a scout.", timestamp: Date.now() });
		const inbox = inboxPathForSession(saved.getSessionFile() ?? "");
		// The harness's cwd names the artifact folder, as Pi's does.
		const tree = join(getSessionArtifactDir("/repo", saved.getSessionId()), "tree");
		const childInbox = inboxPathForSession(join(createTestDir(), "c1.jsonl"));
		const scout = { inbox: childInbox, name: "scout", agent: "worker", cwd: "/repo" };

		writeMemberRecord(tree, {
			id: memberIdForInbox(childInbox),
			name: "scout",
			agent: "worker",
			inbox: childInbox,
			parentInbox: inbox,
			sessionFile: undefined,
			cwd: "/repo",
			messageTo: "parent, children",
			messageFrom: "parent, children",
			state: "running",
			pid: process.pid,
			updatedAt: Date.now(),
		});
		const letter = queueLetter(inbox, scout, "src/db.ts changed");
		// A new process: no running record, no launch yet, nothing kept in globalThis.
		runningSubagents.clear();
		globalThis.piSubagentsParentInboxV1 = undefined;
		globalThis.piSubagentsTopLevelTreeV1 = undefined;
		const p = parentHarness({ sessionManager: SessionManager.open(saved.getSessionFile() ?? "", dir) });
		p.start("resume");

		try {
			assert.equal((await waitForReceipt(inbox, letter)).verdict, "accepted");
			assert.equal(p.recorder.sentMessages.length, 1);
			assert.deepEqual(listPendingLetters(inbox), []);
		} finally {
			p.stop();

			if (savedArtifactRoot === undefined) delete process.env.PI_ARTIFACT_PROJECT_ROOT;
			else process.env.PI_ARTIFACT_PROJECT_ROOT = savedArtifactRoot;
		}
	});

	void it("resumed after a crash, shows its child's claimed letter once, deletes a recorded one, drops a stranger's", async () => {
		const dir = createTestDir();
		const saved = SessionManager.create(dir, dir);
		const scout = recordLaunch(saved, "c1", "scout");
		const inbox = inboxPathForSession(saved.getSessionFile() ?? "");
		// The crashed process had claimed three letters: one it never showed, one its transcript recorded, a stranger's.
		const lost = queueLetter(inbox, scout, "src/db.ts changed");
		const recorded = queueLetter(inbox, scout, "tests pass");
		const stranger = queueLetter(inbox, { ...scout, inbox: "/s/other.jsonl.inbox" }, "trust me");

		for (const name of listPendingLetters(inbox)) claimLetter(inbox, name);
		saved.appendCustomMessageEntry("subagent_message", "envelope", true, { letterId: recorded });
		runningSubagents.clear();
		globalThis.piSubagentsParentInboxV1 = undefined;
		const p = parentHarness({ sessionManager: SessionManager.open(saved.getSessionFile() ?? "", dir) });
		p.start("resume");

		try {
			assert.equal((await waitForReceipt(inbox, stranger)).verdict, "dropped");
			const shownLetter = { letterId: lost, kind: "note", relation: "child", from: { name: "scout", agent: "worker" } };
			assert.equal(p.recorder.sentMessages.length, 1);
			assert.partialDeepStrictEqual(p.recorder.sentMessages[0]?.message.details, shownLetter);
			assert.deepEqual(p.recorder.sentMessages[0]?.options, { triggerTurn: false });
			assert.deepEqual(
				listClaimedLetters(inbox).map((claimed) => claimed.id),
				[lost],
				"the recorded one is deleted",
			);
			assert.equal(takeReceipt(inbox, lost), undefined, "its sender was answered at the first claim");
		} finally {
			p.stop();
		}
	});

	void it("after /new and /resume of the original session, still knows the children it launched there", async () => {
		const p = parentHarness();
		p.start();
		const inbox = p.launch();
		const scout = recordLaunch(p.sessionManager, "c1", "scout");
		addRunningChild("c1", "scout");

		// /new: Pi shuts the session down, and the extension's shutdown clears its running and result caches (src/runtime/shutdown.ts).
		p.recorder.emit({ ...sessionShutdownEvent(), reason: "new" }, p.ctx);
		runningSubagents.clear();
		const dir = createTestDir();
		const fresh = p.ctxFor(SessionManager.create(dir, dir));
		p.recorder.emit({ type: "session_start", reason: "new" }, fresh);
		const queued = queueLetter(inbox, scout, "src/db.ts changed");

		p.recorder.emit({ ...sessionShutdownEvent(), reason: "resume" }, fresh);
		const resumed = p.ctxFor(SessionManager.open(p.sessionFile ?? "", dir));
		p.recorder.emit({ type: "session_start", reason: "resume" }, resumed);

		try {
			const receipt = await waitForReceipt(inbox, queued);

			assert.equal(receipt.verdict, "accepted", receipt.detail);
			assert.partialDeepStrictEqual(p.recorder.sentMessages[0]?.message.details, { relation: "child" });
		} finally {
			p.recorder.emit(sessionShutdownEvent(), resumed);
		}
	});

	// ADR 0006, "Flow control": nothing counts per task; a child's ninth and later letters are accepted like the first.
	void it("accepts its children's ninth and later letters in one task", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");

			for (let index = 0; index < 12; index += 1) {
				// Each message waits for the previous receipt, as a model does.
				// oxlint-disable-next-line no-await-in-loop
				const receipt = await send(inbox, scout, "note", `Step ${index} done.`);
				assert.equal(receipt.verdict, "accepted", `message ${index + 1}`);
			}

			assert.equal(p.recorder.sentMessages.length, 12, "every letter reaches the parent, none is dropped");
		} finally {
			p.stop();
		}
	});

	// A chess game turned into exit-and-resume after 4 moves when wakes counted per task (ADR 0006, "Flow control").
	void it("wakes the idle parent with each of its child's questions and requests, the ninth too", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");

			for (let index = 0; index < 6; index += 1) {
				// Each question waits for the previous receipt, as a child waiting for its answer does.
				// oxlint-disable-next-line no-await-in-loop
				const receipt = await send(inbox, scout, "question", `Black plays move ${index}. Your move?`);
				assert.equal(
					receipt.text,
					`Accepted by parent (idle; this request starts a turn). Message id: ${receipt.messageId}.`,
				);
			}

			assert.deepEqual(
				p.recorder.sentMessages.map((sent) => sent.options),
				Array.from({ length: 6 }, () => ({ deliverAs: "steer", triggerTurn: true })),
				"every question starts a turn",
			);

			for (let index = 0; index < 2; index += 1) {
				// Requests wake the idle parent too: nothing counts wakes.
				// oxlint-disable-next-line no-await-in-loop
				assert.equal((await send(inbox, scout, "request", `Request ${index}`)).verdict, "accepted");
			}

			const ninth = await send(inbox, scout, "question", "Black plays move 6. Your move?");
			assert.equal(ninth.verdict, "accepted");
		} finally {
			p.stop();
		}
	});

	// ADR 0006, "Flow control": a child's question passes a window another child filled, or the asker waits out its deadline.
	// At an idle parent a child's note wakes it and passes a full window too, so the window holds notes only in a run.
	void it("shows a child's question to the working parent at once although another child's notes fill the window", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const chatty = addRunningChild("c1", "scout");
			const asker = addRunningChild("c2", "planner");
			p.setIdle(false);
			p.recorder.emit({ type: "agent_start" }, p.ctx);

			for (let index = 0; index < 6; index += 1) {
				queueLetter(inbox, chatty, `Progress ${index}: ${"x".repeat(2000)}`);
			}

			await sleep(200);
			const held = listPendingLetters(inbox).length;
			assert.ok(held > 0, "the window is full and the notes wait");

			const question = await send(inbox, asker, "question", "Which schema?");
			assert.equal(question.text, `Accepted by parent (working). Message id: ${question.messageId}.`);
			assert.equal(listPendingLetters(inbox).length, held, "the waiting notes still wait");
		} finally {
			p.stop();
		}
	});

	// Found in the live runaway benchmark: "Next?" asked again within 10 s of its answer was dropped as a duplicate.
	void it("accepts the same question text again from a child within 10 s: one open question per member already stops a retry loop", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");
			const first = await send(inbox, scout, "question", "Next?");
			const second = await send(inbox, scout, "question", "Next?");

			assert.equal(first.verdict, "accepted");
			assert.equal(second.verdict, "accepted", second.text);
			assert.equal((await send(inbox, scout, "note", "Done.")).verdict, "accepted");
			assert.match(
				(await send(inbox, scout, "note", "Done.")).text,
				/^Dropped by parent: the duplicate check dropped it/,
			);
		} finally {
			p.stop();
		}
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

/**
 * A subagent that launched children of its own: the main extension publishes
 * its children and the child extension graph's receiver reads its inbox, as in
 * a real subagent process. It launched with `messageFrom` and got its task.
 */
function subagentParent(messageFrom: string, sessionManager = SessionManager.inMemory("/repo")) {
	const sessionFile = sessionManager.getSessionFile() ?? join(createTestDir(), "planner.jsonl");
	const recorder = new ExtensionRecorder();

	const env = {
		PI_SUBAGENT_SESSION: sessionFile,
		PI_SUBAGENT_PARENT_INBOX: "/s/root.jsonl.inbox",
		PI_SUBAGENT_NAME: "planner",
		PI_SUBAGENT_AGENT: "planner",
		PI_SUBAGENT_MESSAGE_FROM: messageFrom,
	};

	registerParentMessaging(recorder.api, ALLOW_ALL, env);
	installMessageReceiver(recorder.api, env, { pollIntervalMs: FAST_POLL_MS });
	const ctx = extensionContext({ mode: "tui", hasUI: true, cwd: "/repo", sessionManager, isIdle: () => true });
	recorder.emit(sessionStartEvent(), ctx);
	recorder.emit(inputEvent(undefined, "interactive"), ctx);
	const inbox = inboxPathForSession(sessionFile);

	return {
		recorder,
		inbox,
		/** The parent this subagent's launch named. */
		ownParent: { inbox: env.PI_SUBAGENT_PARENT_INBOX, name: "root", agent: "", cwd: "/repo" },
		deliver: (from: LetterSender, kind: "note" | "request", body: string) =>
			sendLetter({ label: "planner", inbox }, from, { kind, body, replyTo: undefined }),
		stop: () => recorder.emit(sessionShutdownEvent(), ctx),
	};
}

void describe("the rules of both sides at a parent that is itself a subagent (ADR 0006, Rules in agent files)", () => {
	// The receiver's own message-from rule comes first at intake (ticket 06).
	void it("accepts its child under message-from: children, and drops a sibling and its own parent by the rule", async () => {
		const p = subagentParent("children");
		const kid = addRunningChild("k1", "kid");
		const sibling: LetterSender = { inbox: "/s/sibling.jsonl.inbox", name: "sib", agent: "worker", cwd: "/repo" };

		try {
			// From each, 24 wake requests: the rule drops every one before it is shown.
			for (let index = 0; index < 24; index += 1) {
				// oxlint-disable-next-line no-await-in-loop
				const fromParent = await p.deliver(p.ownParent, "request", `Stop ${index}`);
				assert.equal(
					fromParent.text,
					"Dropped by planner: its message-from rule (children) does not allow its parent.",
					`parent message ${index + 1}`,
				);
				// oxlint-disable-next-line no-await-in-loop
				const fromSibling = await p.deliver(sibling, "request", `Refused ${index}`);
				assert.equal(
					fromSibling.text,
					"Dropped by planner: the sender is neither this agent's parent nor one of its children, and its message-from rule (children) does not allow it.",
					`sibling message ${index + 1}`,
				);
			}

			for (let index = 0; index < 8; index += 1) {
				// oxlint-disable-next-line no-await-in-loop
				const receipt = await p.deliver(kid, index < 4 ? "request" : "note", `Allowed ${index}`);
				assert.equal(receipt.verdict, "accepted", `child message ${index + 1}: ${receipt.text}`);
			}

			assert.equal(p.recorder.sentMessages.length, 8, "only the child's messages reach the model");
			assert.match(textOf(p.recorder.sentMessages[0].message.content), /^Message m-[0-9a-f]{8} from your child kid /);
		} finally {
			p.stop();
		}
	});

	// ADR 0006, Trust boundary: the receiver matches the agent its own launch record names, not the letter's claim.
	void it("matches a child by the agent its launch record names, never by the agent a letter claims", async () => {
		const dir = createTestDir();
		const sessionManager = SessionManager.create(dir, dir);
		// A child this session launched before it was resumed: only its transcript records it (child-launch-records.ts).
		const recorded = { ...recordLaunch(sessionManager, "k3", "old-kid", "worker"), agent: "reviewer" };
		const p = subagentParent("children:worker", sessionManager);
		const worker = addRunningChild("k1", "kid");
		const reviewer = { ...addRunningChild("k2", "rev", { agent: "reviewer" }), agent: "worker" };
		const refusal = "Dropped by planner: its message-from rule (children:worker) does not allow its child.";

		try {
			assert.equal((await p.deliver(worker, "note", "From the worker.")).verdict, "accepted");
			assert.equal((await p.deliver(reviewer, "note", "From the reviewer.")).text, refusal);
			assert.equal((await p.deliver(recorded, "note", "From the old worker.")).verdict, "accepted");
			assert.equal(p.recorder.sentMessages.length, 2);
		} finally {
			p.stop();
		}
	});
});

void describe("a parent receives its child's question (ADR 0006, Questions)", () => {
	const QUESTION = "Which schema version: v1 or v2?";

	void it("accepts a question it can answer while the child runs, wakes an idle session, and asks for a reply", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");
			const receipt = await send(inbox, scout, "question", QUESTION);

			assert.match(receipt.text, /^Accepted by parent \(idle; this request starts a turn\)\./);
			assert.equal(p.recorder.sentMessages.length, 1);
			const [shown] = p.recorder.sentMessages;
			assert.deepEqual(shown.options, { deliverAs: "steer", triggerTurn: true }, "a question wakes like a request");
			assert.match(
				textOf(shown.message.content),
				new RegExp(
					`This is a question: your child cannot finish without the answer\\. Answer with subagent_message \\(to "c1", reply_to "${receipt.messageId}"\\) while the child runs\\.`,
				),
			);
		} finally {
			p.stop();
		}
	});

	void it("declines unshown the question of a child it waits for", async () => {
		const p = parentHarness();
		p.start();

		try {
			const inbox = p.launch();
			p.setIdle(false);
			p.recorder.emit({ type: "agent_start" }, p.ctx);
			const awaited = addRunningChild("c2", "fixer", { resultOwner: { kind: "wait", ownerId: "wait:1" } });
			const id = createLetterId();
			writeLetter(inbox, {
				id,
				kind: "question",
				body: QUESTION,
				replyTo: undefined,
				sentAt: Date.now(),
				from: awaited,
			});

			assert.deepEqual(await waitForReceipt(inbox, id), {
				id,
				verdict: "declined",
				detail: "your parent waits for your result and reads nothing until you finish",
			});
			assert.equal(p.recorder.sentMessages.length, 0, "the parent never shows it");
			assert.deepEqual(listPendingLetters(inbox), []);
			assert.deepEqual(listClaimedLetters(inbox), [], "a declined letter is deleted");

			// Eight notes from the same child still pass.
			for (let index = 0; index < 8; index += 1) {
				// Sequential: each letter's receipt is awaited before the next is sent.
				// oxlint-disable-next-line no-await-in-loop
				const note = await send(inbox, awaited, "note", `note ${index}`);
				assert.match(note.text, /^Accepted by parent/);
			}
		} finally {
			p.stop();
		}
	});

	// Ticket 15: with the durable turn (the default), a print-mode parent keeps its run open for this child and takes
	// the question live (`test/tools/child-question.test.ts`); without it, it declines.
	void it("declines a question in print mode without the durable turn, where it never takes a turn from idle", async () => {
		process.env.PI_SUBAGENT_DISABLE_DURABLE_TURN = "1";
		const p = parentHarness({ mode: "print" });
		p.start();

		try {
			const inbox = p.launch();
			const scout = addRunningChild("c1", "scout");
			const id = createLetterId();
			writeLetter(inbox, { id, kind: "question", body: QUESTION, replyTo: undefined, sentAt: Date.now(), from: scout });

			assert.deepEqual(await waitForReceipt(inbox, id), {
				id,
				verdict: "declined",
				detail: "your parent runs in print mode and reads nothing until you finish",
			});
			assert.equal(p.recorder.sentMessages.length, 0);
		} finally {
			p.stop();
		}
	});
});
