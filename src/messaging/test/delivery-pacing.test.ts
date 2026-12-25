import { dirname, join } from "node:path";
import { afterEach, beforeEach, mock } from "node:test";
import { type ExtensionContext, SessionManager } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../message-receiver.ts";
import {
	forgetOpenQuestion,
	recordOpenQuestion,
	setWaitingForAnswer,
	settlementOf,
} from "../questions/open-question.ts";
import {
	countUnreadFrom,
	createLetterId,
	inboxPathForSession,
	type Letter,
	type LetterSender,
	listPendingLetters,
	takeReceipt,
	writeLetter,
} from "../inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { assistantMessage } from "../../../test/support/agent-loop-messages.ts";
import { inputEvent, sessionShutdownEvent, sessionStartEvent } from "../../../test/support/extension-events.ts";

const PARENT: LetterSender = { inbox: "/sessions/parent.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

const WINDOW_BYTES = 8 * 1024;

const FAST_POLL_MS = 20;

const RECEIPT_POLLS = 10;

const DUPLICATE_DROP =
	"the duplicate check dropped it: the same text and kind with the same reply_to from this sender within 10 s";

function letter(overrides: Partial<Letter> = {}) {
	const built: Letter = {
		id: createLetterId(),
		kind: "note",
		body: "Switch to the v2 schema.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: PARENT,
		...overrides,
	};

	return built;
}

function bigNote(index: number) {
	return letter({ body: `note ${index} ${"x".repeat(2000)}`, sentAt: Date.now() + index });
}

function textOf(content: string | Array<{ type: string; text?: string }>) {
	return Array.isArray(content) ? content.map((part) => part.text ?? "").join("") : content;
}

function poll() {
	mock.timers.tick(FAST_POLL_MS);
}

function waitForReceipt(inbox: string, id: string) {
	for (let polls = 0; polls < RECEIPT_POLLS; polls += 1) {
		const receipt = takeReceipt(inbox, id);

		if (receipt) return receipt;
		poll();
	}

	throw new Error(`No receipt of ${id} after ${RECEIPT_POLLS} receiver polls`);
}

interface Receiver {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	inbox: string;
	sessionFile: string;
	setIdle(idle: boolean): void;
	shownBodies(): string[];
	bytesSince(from: number): number;
	modelAnswers(): void;
	modelWorks(): void;
	stop(): void;
}

function startedReceiver(sessionFile = join(createTestDir(), "child.jsonl")) {
	const recorder = new ExtensionRecorder();
	let idle = true;

	installMessageReceiver(
		recorder.api,
		{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT.inbox },
		{ pollIntervalMs: FAST_POLL_MS },
	);
	const sessionManager = SessionManager.open(sessionFile, dirname(sessionFile), "/repo");
	const loop = new AbortController();

	const ctx = extensionContext({
		mode: "tui",
		hasUI: true,
		cwd: "/repo",
		isIdle: () => idle,
		liveSignal: () => (idle ? undefined : loop.signal),
		sessionManager,
	});

	recorder.emit(sessionStartEvent(), ctx);
	recorder.emit(inputEvent(undefined, "interactive"), ctx);
	const messages = () => recorder.sentMessages.filter((sent) => sent.message.customType === "subagent_message");
	let recorded = 0;

	const receiver: Receiver = {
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
		modelWorks: () => {
			sessionManager.appendMessage(assistantMessage("stop"));
		},
		stop: () => recorder.emit(sessionShutdownEvent(), ctx),
	};

	return receiver;
}

void describe("flow control at the receiver (ADR 0006, Flow control)", () => {
	beforeEach(() => {
		mock.timers.enable({ apis: ["setInterval"] });
	});

	afterEach(() => {
		mock.timers.reset();
	});

	void it("shows an idle receiver at most one window of notes, the rest one window per model answer, all in order, none dropped", () => {
		const h = startedReceiver();
		const sent = Array.from({ length: 20 }, (_, index) => bigNote(index));

		try {
			for (const note of sent) writeLetter(h.inbox, note);
			poll();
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
				poll();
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

	void it("lets the first letter of a window pass whatever its size", () => {
		const h = startedReceiver();

		try {
			const big = letter({ body: "y".repeat(2048) });
			writeLetter(h.inbox, big);
			assert.equal(waitForReceipt(h.inbox, big.id).verdict, "accepted");
			assert.equal(h.shownBodies().length, 1);
		} finally {
			h.stop();
		}
	});

	void it("accepts the ninth, twenty-fifth and fortieth letter from one sender in one task: nothing counts against a task", () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 40; index += 1) {
				const sent = letter({ body: `Step ${index}.`, sentAt: Date.now() + index });
				writeLetter(h.inbox, sent);
				assert.equal(waitForReceipt(h.inbox, sent.id).verdict, "accepted", `letter ${index + 1}`);
				h.modelAnswers();
			}

			assert.equal(h.shownBodies().length, 40);
		} finally {
			h.stop();
		}
	});

	void it("passes the answer to the member's open question through a full window, with its sender's earlier letters, and settles the wait", () => {
		const h = startedReceiver();
		const question = createLetterId();
		recordOpenQuestion({ id: question, body: "Which schema?", askedAt: Date.now() });

		try {
			const notes = Array.from({ length: 6 }, (_, index) => bigNote(index));

			for (const note of notes) writeLetter(h.inbox, note);
			poll();
			const held = listPendingLetters(h.inbox).length;
			assert.ok(held > 0, "the window is full and notes wait");

			const answer = letter({ body: "Use schema v2.", replyTo: question, sentAt: Date.now() + 100 });
			writeLetter(h.inbox, answer);
			assert.equal(waitForReceipt(h.inbox, answer.id).verdict, "accepted");
			assert.deepEqual(
				settlementOf(question),
				{ as: "answered", letterId: answer.id },
				"the wait is settled without another turn",
			);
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

	void it("passes a request that wakes the idle receiver through a full window; a note waits for the next turn", () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 6; index += 1) writeLetter(h.inbox, bigNote(index));
			poll();
			const note = letter({ body: "A note waits.", sentAt: Date.now() + 50 });
			writeLetter(h.inbox, note);
			poll();
			assert.ok(!h.shownBodies().includes(note.body), "a note behind a full window waits");

			const request = letter({ kind: "request", body: "Act now.", sentAt: Date.now() + 60 });
			writeLetter(h.inbox, request);
			assert.equal(waitForReceipt(h.inbox, request.id).verdict, "accepted");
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

	void it("passes a request that ends a working member's wait for its answer through a full window, and names the wait in each receipt", () => {
		const h = startedReceiver();
		const question = createLetterId();
		recordOpenQuestion({ id: question, body: "Which schema?", askedAt: Date.now() });
		setWaitingForAnswer(true);
		h.setIdle(false);
		h.recorder.emit({ type: "agent_start" }, h.ctx);

		try {
			const note = letter({ body: "A note waits.", sentAt: Date.now() });
			writeLetter(h.inbox, note);
			const noteReceipt = waitForReceipt(h.inbox, note.id);
			assert.equal(noteReceipt.verdict, "accepted");
			assert.equal(
				noteReceipt.detail,
				`waiting for your answer to ${question}; it reads this note when the wait ends: reply with reply_to ${question}, or send a request`,
			);

			for (let index = 0; index < 6; index += 1) writeLetter(h.inbox, bigNote(index));
			poll();
			assert.ok(listPendingLetters(h.inbox).length > 0, "the window is full and notes wait");

			const request = letter({ kind: "request", body: "Stop waiting; check the build.", sentAt: Date.now() + 100 });
			writeLetter(h.inbox, request);
			const receipt = waitForReceipt(h.inbox, request.id);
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

	void it("keeps the same short answer to two different questions, and the same text as a request after a note; drops a repeat within 10 s", () => {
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
				letter({ kind: "request", body: "Done.", sentAt: at + 20_002 }),
				letter({ kind: "request", body: "Done.", sentAt: at + 20_003 }),
			]) {
				writeLetter(h.inbox, sent);
				const receipt = waitForReceipt(h.inbox, sent.id);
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

	void it("stops a chatty sender at 4 unread letters while the receiver works: claimed but unrecorded letters are unread", () => {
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

					poll();
				}

				h.modelWorks();
				poll();
			}

			assert.equal(written, 4, "no transcript records the claimed letters here, so none of them is read");
			assert.ok(refused > 0);
			assert.equal(h.shownBodies().length, 4, "the steer queue holds no more than the sender may have unread");
		} finally {
			h.stop();
		}
	});

	void it("counts UTF-8 bytes: multibyte notes fill the window sooner", () => {
		const h = startedReceiver();

		try {
			for (let index = 0; index < 6; index += 1) {
				writeLetter(h.inbox, letter({ body: `€${index} ${"€".repeat(680)}`, sentAt: Date.now() + index }));
			}

			poll();
			assert.ok(h.bytesSince(0) <= WINDOW_BYTES + 2560, `${h.bytesSince(0)} bytes`);
			assert.ok(h.shownBodies().length <= 4, "about 2.5 KiB each: at most four fit");
			assert.ok(listPendingLetters(h.inbox).length >= 2);
		} finally {
			h.stop();
		}
	});

	void it("opens a new window for a new session in the same process", () => {
		const first = startedReceiver();

		for (let index = 0; index < 6; index += 1) writeLetter(first.inbox, bigNote(index));
		poll();
		assert.ok(listPendingLetters(first.inbox).length > 0, "the first session's window is full");
		first.stop();

		const second = startedReceiver();

		try {
			const note = letter({ body: "A new session reads this." });
			writeLetter(second.inbox, note);
			assert.equal(waitForReceipt(second.inbox, note.id).verdict, "accepted");
			assert.deepEqual(second.shownBodies(), [note.body]);
		} finally {
			second.stop();
		}
	});

	void it("keeps the window's spend across a reload: the new runtime shows nothing more before the model answers", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const first = startedReceiver(sessionFile);

		for (let index = 0; index < 6; index += 1) writeLetter(first.inbox, bigNote(index));
		poll();
		const pendingBefore = listPendingLetters(first.inbox).length;
		first.recorder.emit({ type: "session_shutdown", reason: "reload" }, first.ctx);

		const reloaded = new ExtensionRecorder();
		installMessageReceiver(
			reloaded.api,
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT.inbox },
			{ pollIntervalMs: FAST_POLL_MS },
		);

		const ctx = extensionContext({
			mode: "tui",
			cwd: "/repo",
			isIdle: () => true,
			sessionManager: first.ctx.sessionManager,
		});

		reloaded.emit({ type: "session_start", reason: "reload" }, ctx);

		try {
			poll();
			assert.equal(listPendingLetters(first.inbox).length, pendingBefore, "no new window without a model answer");
			first.modelAnswers();
			poll();
			assert.ok(listPendingLetters(first.inbox).length < pendingBefore, "the model's answer opens the next window");
		} finally {
			reloaded.emit(sessionShutdownEvent(), ctx);
		}
	});
});
