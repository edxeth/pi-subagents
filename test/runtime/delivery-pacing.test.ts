import { join } from "node:path";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import {
	answeredBy,
	forgetOpenQuestion,
	recordOpenQuestion,
	setWaitingForAnswer,
} from "../../src/runtime/open-question.ts";
import {
	countUnreadFrom,
	createLetterId,
	inboxPathForSession,
	type Letter,
	type LetterSender,
	listPendingLetters,
	type Receipt,
	takeReceipt,
	writeLetter,
} from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it, sleep } from "../support/index.ts";
import { extensionContext } from "../support/extension-context.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { assistantMessage } from "../tools/agent-loop-messages.ts";
import { inputEvent, sessionShutdownEvent, sessionStartEvent } from "../tools/extension-events.ts";

/**
 * Flow control at the receiver (ADR 0006, "Flow control"): each delivery
 * window shows at most 8 KiB of rendered letters (the first letter of a window
 * always passes); the next window opens when the model answers, never on a poll;
 * the letters a member is blocked on (the answer to its open question,
 * a child's question, a letter that wakes an idle receiver or ends a wait for
 * the answer) pass a full window with their sender's earlier letters, in order.
 * Nothing is dropped for volume and nothing counts against a task.
 */

const PARENT: LetterSender = { inbox: "/sessions/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

/** The delivery window of the flow-control contract: 8 KiB of rendered letters per receiver turn. */
const WINDOW_BYTES = 8 * 1024;

const FAST_POLL_MS = 20;

/** Several backstop polls of the receiver. */
const POLLS_MS = 150;

const WAIT_LIMIT_MS = 3000;

const DUPLICATE_DROP =
	"the duplicate check dropped it: the same text and kind with the same reply_to from this sender within 10 s";

function letter(overrides: Partial<Letter> = {}): Letter {
	return {
		id: createLetterId(),
		kind: "note",
		body: "Switch to the v2 schema.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: PARENT,
		...overrides,
	};
}

/** A note whose rendered letter is about 2.4 KiB: three of them fill a window. */
function bigNote(index: number): Letter {
	return letter({ body: `note ${index} ${"x".repeat(2000)}`, sentAt: Date.now() + index });
}

/** The text of a shown message's content. */
function textOf(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
}

async function waitForReceipt(inbox: string, id: string): Promise<Receipt> {
	const deadline = Date.now() + WAIT_LIMIT_MS;

	for (;;) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;

		if (Date.now() > deadline) throw new Error(`Timed out waiting for the receipt of ${id}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(5);
	}
}

interface Receiver {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	inbox: string;
	sessionFile: string;
	setIdle(idle: boolean): void;
	/** The bodies shown to the model, in order. */
	shownBodies(): string[];
	/** Rendered bytes shown since index `from` of the sent messages. */
	bytesSince(from: number): number;
	/**
	 * The model answers: the session holds every letter shown so far, as Pi records it, then the model's answer,
	 * and the next delivery window opens. No transcript file is written, so every claimed letter stays unread.
	 */
	modelAnswers(): void;
	stop(): void;
}

/** A session with a file, as a child's; the test appends what Pi would record. */
function childSessionManager(sessionFile: string): SessionManager {
	const sessionManager = SessionManager.inMemory("/repo");
	sessionManager.getSessionFile = () => sessionFile;

	return sessionManager;
}

/** A started child receiver that got its launch task, as `pi` does for a launch: session start, then the task prompt. */
function startedReceiver(sessionFile = join(createTestDir(), "child.jsonl")): Receiver {
	const recorder = new ExtensionRecorder();
	let idle = true;

	installMessageReceiver(
		recorder.api,
		{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT.inbox },
		{ pollIntervalMs: FAST_POLL_MS },
	);
	const sessionManager = childSessionManager(sessionFile);
	const ctx = extensionContext({ mode: "tui", hasUI: true, cwd: "/repo", isIdle: () => idle, sessionManager });
	const loop = new AbortController();
	Object.defineProperty(ctx, "signal", { get: () => (idle ? undefined : loop.signal) });
	recorder.emit(sessionStartEvent(), ctx);
	recorder.emit(inputEvent(undefined, "interactive"), ctx);
	const messages = () => recorder.sentMessages.filter((sent) => sent.message.customType === "subagent_message");
	let recorded = 0;

	return {
		recorder,
		ctx,
		inbox: inboxPathForSession(sessionFile),
		sessionFile,
		setIdle: (value) => {
			idle = value;
		},
		shownBodies: () => messages().map((sent) => textOf(sent.message.content).split("\n")[2] ?? ""),
		bytesSince: (from) =>
			messages()
				.slice(from)
				.reduce((sum, sent) => sum + Buffer.byteLength(textOf(sent.message.content), "utf8"), 0),
		modelAnswers: () => {
			for (const sent of messages().slice(recorded)) {
				const { customType, content, display, details } = sent.message;
				sessionManager.appendCustomMessageEntry(customType, content, display, details);
			}

			recorded = messages().length;
			sessionManager.appendMessage(assistantMessage("stop"));
		},
		stop: () => recorder.emit(sessionShutdownEvent(), ctx),
	};
}

void describe("flow control at the receiver (ADR 0006, Flow control)", () => {
	void it("shows an idle receiver at most one window of notes, the rest one window per model answer, all in order, none dropped", async () => {
		const h = startedReceiver();
		const sent = Array.from({ length: 20 }, (_, index) => bigNote(index));

		try {
			for (const note of sent) writeLetter(h.inbox, note);
			await sleep(POLLS_MS);
			const firstWindow = h.shownBodies().length;
			assert.ok(firstWindow >= 1 && h.bytesSince(0) <= WINDOW_BYTES + 2560, `${h.bytesSince(0)} bytes`);
			assert.ok(
				h.bytesSince(0) - Buffer.byteLength(textOf(h.recorder.sentMessages.at(-1)?.message.content ?? "")) <
					WINDOW_BYTES,
				"the window is under 8 KiB before its last letter",
			);
			assert.equal(listPendingLetters(h.inbox).length, 20 - firstWindow, "the backstop polls drain nothing more");

			for (let turns = 0; turns < 20 && listPendingLetters(h.inbox).length > 0; turns += 1) {
				const before = h.recorder.sentMessages.length;
				h.modelAnswers();
				// oxlint-disable-next-line no-await-in-loop
				await sleep(POLLS_MS);
				assert.ok(h.bytesSince(before) <= WINDOW_BYTES + 2560, `turn ${turns}: ${h.bytesSince(before)} bytes`);
			}

			assert.deepEqual(
				h.shownBodies(),
				sent.map((note) => note.body),
				"every note shown once, in send order",
			);
		} finally {
			h.stop();
		}
	});

	void it("lets the first letter of a window pass whatever its size", async () => {
		const h = startedReceiver();

		try {
			const big = letter({ body: "y".repeat(2048) });
			writeLetter(h.inbox, big);
			assert.equal((await waitForReceipt(h.inbox, big.id)).verdict, "accepted");
			assert.equal(h.shownBodies().length, 1);
		} finally {
			h.stop();
		}
	});

	void it("accepts the ninth, twenty-fifth and fortieth letter from one sender in one task: nothing counts against a task", async () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 40; index += 1) {
				const sent = letter({ body: `Step ${index}.`, sentAt: Date.now() + index });
				writeLetter(h.inbox, sent);
				// oxlint-disable-next-line no-await-in-loop
				assert.equal((await waitForReceipt(h.inbox, sent.id)).verdict, "accepted", `letter ${index + 1}`);
				h.modelAnswers();
			}

			assert.equal(h.shownBodies().length, 40);
		} finally {
			h.stop();
		}
	});

	void it("passes the answer to the member's open question through a full window, with its sender's earlier letters, and settles the wait", async () => {
		const h = startedReceiver();
		const question = createLetterId();
		recordOpenQuestion({ id: question, body: "Which schema?", askedAt: Date.now() });

		try {
			const notes = Array.from({ length: 6 }, (_, index) => bigNote(index));

			for (const note of notes) writeLetter(h.inbox, note);
			await sleep(POLLS_MS);
			const held = listPendingLetters(h.inbox).length;
			assert.ok(held > 0, "the window is full and notes wait");

			const answer = letter({ body: "Use schema v2.", replyTo: question, sentAt: Date.now() + 100 });
			writeLetter(h.inbox, answer);
			assert.equal((await waitForReceipt(h.inbox, answer.id)).verdict, "accepted");
			assert.equal(answeredBy(question), answer.id, "the wait is settled without another turn");
			assert.deepEqual(
				h.shownBodies(),
				[...notes.map((note) => note.body), answer.body],
				"the answer comes after its sender's earlier notes, in order",
			);
		} finally {
			h.stop();
			forgetOpenQuestion();
		}
	});

	void it("passes a request that wakes the idle receiver through a full window; a note waits for the next turn", async () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 6; index += 1) writeLetter(h.inbox, bigNote(index));
			await sleep(POLLS_MS);
			const note = letter({ body: "A note waits.", sentAt: Date.now() + 50 });
			writeLetter(h.inbox, note);
			await sleep(POLLS_MS);
			assert.ok(!h.shownBodies().includes(note.body), "a note behind a full window waits");

			const request = letter({ kind: "request", body: "Act now.", sentAt: Date.now() + 60 });
			writeLetter(h.inbox, request);
			assert.equal((await waitForReceipt(h.inbox, request.id)).verdict, "accepted");
			assert.equal(h.shownBodies().at(-1), request.body, "the request wakes the receiver");
			assert.deepEqual(
				h.recorder.sentMessages.at(-1)?.options,
				{ deliverAs: "steer", triggerTurn: true },
				"and starts a turn",
			);
		} finally {
			h.stop();
		}
	});

	void it("passes a request that ends a working member's wait for its answer through a full window, and names the wait in each receipt", async () => {
		const h = startedReceiver();
		const question = createLetterId();
		recordOpenQuestion({ id: question, body: "Which schema?", askedAt: Date.now() });
		// The member waits in subagent_wait_answer: a tool call of a run, not an idle session.
		setWaitingForAnswer(true);
		h.setIdle(false);
		h.recorder.emit({ type: "agent_start" }, h.ctx);

		try {
			const note = letter({ body: "A note waits.", sentAt: Date.now() });
			writeLetter(h.inbox, note);
			const noteReceipt = await waitForReceipt(h.inbox, note.id);
			assert.equal(noteReceipt.verdict, "accepted");
			assert.equal(
				noteReceipt.detail,
				`waiting for your answer to ${question}; it reads this note when the wait ends: reply with reply_to ${question}, or send a request`,
			);

			for (let index = 0; index < 6; index += 1) writeLetter(h.inbox, bigNote(index));
			await sleep(POLLS_MS);
			assert.ok(listPendingLetters(h.inbox).length > 0, "the window is full and notes wait");

			const request = letter({ kind: "request", body: "Stop waiting; check the build.", sentAt: Date.now() + 100 });
			writeLetter(h.inbox, request);
			const receipt = await waitForReceipt(h.inbox, request.id);
			assert.equal(receipt.verdict, "accepted");
			assert.equal(receipt.detail, `waiting for your answer to ${question}; this request ends its wait`);
			assert.equal(h.shownBodies().at(-1), request.body, "the request passes the full window");
			assert.deepEqual(
				h.recorder.sentMessages.at(-1)?.options,
				{ deliverAs: "steer", triggerTurn: true },
				"shown as a steer: the wait's tool call returns, and the next request holds it",
			);
		} finally {
			setWaitingForAnswer(false);
			h.stop();
			forgetOpenQuestion();
		}
	});

	// The duplicate contract of README "Limits".
	void it("keeps the same short answer to two different questions, and the same text as a request after a note; drops a repeat within 10 s", async () => {
		const h = startedReceiver();
		const firstQuestion = createLetterId();
		const secondQuestion = createLetterId();
		const at = Date.now();

		try {
			const verdicts = [];

			for (const sent of [
				letter({ body: "Yes.", replyTo: firstQuestion, sentAt: at }),
				letter({ body: "Yes.", replyTo: secondQuestion, sentAt: at + 1000 }),
				letter({ body: "Yes.", replyTo: firstQuestion, sentAt: at + 2000 }),
				letter({ body: "Yes.", replyTo: firstQuestion, sentAt: at + 11_000 }),
				letter({ body: "Done.", sentAt: at }),
				letter({ body: "Done.", sentAt: at + 10_000 }),
				letter({ body: "Done.", sentAt: at + 20_001 }),
				// The same text as a request is an escalation, not a repeat: it may wake or end a wait where the note did not.
				letter({ kind: "request", body: "Done.", sentAt: at + 20_002 }),
				letter({ kind: "request", body: "Done.", sentAt: at + 20_003 }),
			]) {
				writeLetter(h.inbox, sent);
				// oxlint-disable-next-line no-await-in-loop
				const receipt = await waitForReceipt(h.inbox, sent.id);
				verdicts.push(receipt.verdict === "dropped" ? receipt.detail : receipt.verdict);
			}

			assert.deepEqual(verdicts, [
				"accepted",
				"accepted",
				DUPLICATE_DROP,
				"accepted",
				"accepted",
				DUPLICATE_DROP,
				"accepted",
				"accepted",
				DUPLICATE_DROP,
			]);
		} finally {
			h.stop();
		}
	});

	// Found in review: Pi delivers one steer per turn, so a working receiver must not claim more than its senders may
	// have unread; the sender counts the letters the receiver claimed but its transcript has not recorded.
	void it("stops a chatty sender at 4 unread letters while the receiver works: claimed but unrecorded letters are unread", async () => {
		const h = startedReceiver();
		h.setIdle(false);
		h.recorder.emit({ type: "agent_start" }, h.ctx);
		let written = 0;
		let refused = 0;

		try {
			for (let turn = 0; turn < 5; turn += 1) {
				for (let attempt = 0; attempt < 10; attempt += 1) {
					if (countUnreadFrom(h.inbox, PARENT.inbox) >= 4) refused += 1;
					else {
						writeLetter(h.inbox, letter({ body: `progress ${written}`, sentAt: Date.now() + written }));
						written += 1;
					}

					// oxlint-disable-next-line no-await-in-loop
					await sleep(10);
				}

				h.modelAnswers();
				// oxlint-disable-next-line no-await-in-loop
				await sleep(POLLS_MS);
			}

			assert.equal(written, 4, "no transcript records the claimed letters here, so none of them is read");
			assert.ok(refused > 0);
			assert.equal(h.shownBodies().length, 4, "the steer queue holds no more than the sender may have unread");
		} finally {
			h.stop();
		}
	});

	void it("counts UTF-8 bytes: multibyte notes fill the window sooner", async () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 6; index += 1) {
				writeLetter(h.inbox, letter({ body: `€${index} ${"€".repeat(680)}`, sentAt: Date.now() + index }));
			}

			await sleep(POLLS_MS);
			assert.ok(h.bytesSince(0) <= WINDOW_BYTES + 2560, `${h.bytesSince(0)} bytes`);
			assert.ok(h.shownBodies().length <= 4, "about 2.5 KiB each: at most four fit");
			assert.ok(listPendingLetters(h.inbox).length >= 2);
		} finally {
			h.stop();
		}
	});

	void it("opens a new window for a new session in the same process", async () => {
		const first = startedReceiver();

		for (let index = 0; index < 6; index += 1) writeLetter(first.inbox, bigNote(index));
		await sleep(POLLS_MS);
		assert.ok(listPendingLetters(first.inbox).length > 0, "the first session's window is full");
		first.stop();

		const second = startedReceiver();

		try {
			const note = letter({ body: "A new session reads this." });
			writeLetter(second.inbox, note);
			assert.equal((await waitForReceipt(second.inbox, note.id)).verdict, "accepted");
			assert.deepEqual(second.shownBodies(), [note.body]);
		} finally {
			second.stop();
		}
	});

	void it("keeps the window's spend across a reload: the new runtime shows nothing more before the model answers", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const first = startedReceiver(sessionFile);

		for (let index = 0; index < 6; index += 1) writeLetter(first.inbox, bigNote(index));
		await sleep(POLLS_MS);
		const pendingBefore = listPendingLetters(first.inbox).length;
		first.recorder.emit({ type: "session_shutdown", reason: "reload" }, first.ctx);

		const reloaded = new ExtensionRecorder();
		installMessageReceiver(
			reloaded.api,
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT.inbox },
			{ pollIntervalMs: FAST_POLL_MS },
		);

		// The reload keeps the session; the first runtime's `modelAnswers` appends to the session the new runtime reads.
		const ctx = extensionContext({
			mode: "tui",
			cwd: "/repo",
			isIdle: () => true,
			sessionManager: first.ctx.sessionManager,
		});

		reloaded.emit({ type: "session_start", reason: "reload" }, ctx);

		try {
			await sleep(POLLS_MS);
			assert.equal(listPendingLetters(first.inbox).length, pendingBefore, "no new window without a model answer");
			first.modelAnswers();
			await sleep(POLLS_MS);
			assert.ok(listPendingLetters(first.inbox).length < pendingBefore, "the model's answer opens the next window");
		} finally {
			reloaded.emit(sessionShutdownEvent(), ctx);
		}
	});
});
