import { appendFileSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AgentBeforeSettleEvent, ExtensionContext, SessionBoundaryDraft } from "@earendil-works/pi-coding-agent";
import { renderMessageEnvelope } from "../../src/runtime/message-envelope.ts";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { createLetterId, inboxPathForSession, type Letter, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, extensionContext, ExtensionRecorder, it, sleep } from "../support/index.ts";
import {
	sessionShutdownEvent,
	sessionStartEvent,
	toolExecutionEndEvent,
	turnEndEvent,
} from "../tools/extension-events.ts";

/** The text of a custom message's content, which Pi allows as a string or text blocks. */
function textOf(content: string | Array<{ type: string; text?: string }>): string {
	return Array.isArray(content) ? content.map((block) => block.text ?? "").join("") : content;
}

const PARENT_INBOX = "/sessions/parent.jsonl.inbox";

const FAST_POLL_MS = 20;

/** Long enough that only the file watcher can claim a letter within a test. */
const NO_POLL_MS = 60_000;

const WAIT_LIMIT_MS = 3000;

async function waitFor(condition: () => boolean, what: string): Promise<void> {
	const deadline = Date.now() + WAIT_LIMIT_MS;

	while (!condition()) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		// Polling is sequential by nature.
		// oxlint-disable-next-line no-await-in-loop
		await sleep(5);
	}
}

function letter(overrides: Partial<Letter> = {}): Letter {
	return {
		id: createLetterId(),
		kind: "note",
		body: "Switch to the v2 schema.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: { inbox: PARENT_INBOX, name: "root", agent: "", cwd: "/repo" },
		...overrides,
	};
}

interface ReceiverHarness {
	recorder: ExtensionRecorder;
	ctx: ExtensionContext;
	sessionFile: string;
	inbox: string;
	setIdle(idle: boolean): void;
	start(): void;
	stop(): void;
}

function receiverHarness(
	options: {
		mode?: ExtensionContext["mode"];
		pollIntervalMs?: number;
		env?: NodeJS.ProcessEnv;
		/** The `message-from` rule the launch passed; unset means the variable is absent. */
		messageFrom?: string;
	} = {},
): ReceiverHarness {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const recorder = new ExtensionRecorder();
	let idle = true;
	const mode = options.mode ?? "tui";

	const launchEnv: NodeJS.ProcessEnv = { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX };

	if (options.messageFrom !== undefined) launchEnv.PI_SUBAGENT_MESSAGE_FROM = options.messageFrom;
	installMessageReceiver(recorder.api, options.env ?? launchEnv, {
		pollIntervalMs: options.pollIntervalMs ?? FAST_POLL_MS,
	});

	const ctx = extensionContext({ mode, hasUI: mode === "tui", cwd: "/repo", isIdle: () => idle });

	return {
		recorder,
		ctx,
		sessionFile,
		inbox: inboxPathForSession(sessionFile),
		setIdle: (value) => {
			idle = value;
		},
		start: () => recorder.emit(sessionStartEvent(), ctx),
		stop: () => recorder.emit(sessionShutdownEvent(), ctx),
	};
}

/** A boundary event; `entries` holds what earlier handlers at the same boundary drafted. */
function beforeSettleEvent(entries: SessionBoundaryDraft[] = []): AgentBeforeSettleEvent {
	return {
		type: "agent_before_settle",
		entries,
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: true },
		outcome: "completed",
	};
}

/** The entry Pi persists for a delivered letter. */
function recordedEntry(letterId: string) {
	return {
		type: "custom_message",
		id: "e1",
		parentId: null,
		customType: "subagent_message",
		content: "envelope",
		display: true,
		details: { letterId },
	};
}

void describe("child message receiver (ADR 0006, Delivery by receiver state)", () => {
	void it("shows a letter to a working child as a steer and answers with its open tool", async () => {
		const h = receiverHarness();
		h.setIdle(false);
		h.start();

		try {
			h.recorder.emit({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: {} }, h.ctx);
			h.recorder.emit(
				{ type: "tool_execution_start", toolCallId: "t2", toolName: "read", args: {}, parentToolCallId: "t1" },
				h.ctx,
			);
			const sent = letter({ body: "/cmd and /skill:x stay text" });
			writeLetter(h.inbox, sent);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the steer");

			const [{ message, options }] = h.recorder.sentMessages;
			assert.deepEqual(options, { deliverAs: "steer", triggerTurn: true });
			assert.equal(message.customType, "subagent_message");
			assert.equal(message.display, true);
			assert.deepEqual(message.details, {
				letterId: sent.id,
				kind: "note",
				relation: "parent",
				from: { name: "root", agent: "" },
				replyTo: undefined,
			});
			assert.ok(textOf(message.content).includes("\n\n/cmd and /skill:x stay text\n\n"));
			assert.equal(h.recorder.sentUserMessages.length, 0, "a user message would run slash commands");
			assert.match(takeReceipt(h.inbox, sent.id)?.detail ?? "", /^running bash for \d+s$/);
			assert.equal(takeReceipt(h.inbox, sent.id), undefined);

			h.recorder.emit(toolExecutionEndEvent("t1", "bash", { content: [] }), h.ctx);
			const second = letter();
			writeLetter(h.inbox, second);
			await waitFor(() => h.recorder.sentMessages.length === 2, "the second steer");
			assert.deepEqual(takeReceipt(h.inbox, second.id), { id: second.id, verdict: "accepted", detail: "working" });
		} finally {
			h.stop();
		}
	});

	void it("wakes an idle interactive child for a request and records a note without a turn", async () => {
		const h = receiverHarness();
		h.start();

		try {
			const note = letter();
			writeLetter(h.inbox, note);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the note");
			assert.deepEqual(h.recorder.sentMessages[0].options, { triggerTurn: false });
			assert.equal(takeReceipt(h.inbox, note.id)?.detail, "idle; it reads this at its next turn");

			// Its own text: the same text from the same sender within 10 s is a duplicate (ticket 06).
			const request = letter({ kind: "request", body: "Run the migration now." });
			writeLetter(h.inbox, request);
			await waitFor(() => h.recorder.sentMessages.length === 2, "the request");
			assert.deepEqual(h.recorder.sentMessages[1].options, { deliverAs: "steer", triggerTurn: true });
			assert.equal(takeReceipt(h.inbox, request.id)?.detail, "idle; this request starts a turn");
		} finally {
			h.stop();
		}
	});

	void it("never starts a turn from idle in print mode", async () => {
		const h = receiverHarness({ mode: "print" });
		h.start();

		try {
			writeLetter(h.inbox, letter({ kind: "request" }));
			await waitFor(() => h.recorder.sentMessages.length === 1, "the request");
			assert.deepEqual(h.recorder.sentMessages[0].options, { triggerTurn: false });
		} finally {
			h.stop();
		}
	});

	void it("records letters queued before the session started without a turn", () => {
		const h = receiverHarness();
		const queued = letter({ kind: "request" });
		writeLetter(h.inbox, queued);
		h.start();

		try {
			assert.deepEqual(
				h.recorder.sentMessages.map((sent) => sent.options),
				[{ triggerTurn: false }],
			);
			assert.equal(takeReceipt(h.inbox, queued.id)?.verdict, "accepted");
		} finally {
			h.stop();
		}
	});

	void it("claims through the folder watcher without waiting for the poll", async () => {
		const h = receiverHarness({ pollIntervalMs: NO_POLL_MS });
		h.start();

		try {
			writeLetter(h.inbox, letter());
			await waitFor(() => h.recorder.sentMessages.length === 1, "the watcher");
		} finally {
			h.stop();
		}
	});

	void it("drops at intake a letter its message-from rule refuses, an oversized body, and a corrupt letter", async () => {
		const h = receiverHarness();
		h.start();

		try {
			const stranger = letter({
				from: { inbox: "/sessions/other.jsonl.inbox", name: "w9", agent: "worker", cwd: "/" },
			});

			const oversized = letter({ body: "x".repeat(2049) });
			const question = letter({ kind: "question" });
			writeLetter(h.inbox, stranger);
			writeLetter(h.inbox, oversized);
			writeLetter(h.inbox, question);
			writeFileSync(join(h.inbox, "009999999999999-000000000001-m-0badf00d.json"), "{torn");
			await waitFor(() => !existsSync(join(h.inbox, "009999999999999-000000000001-m-0badf00d.json")), "the claims");
			await waitFor(() => readdirSync(join(h.inbox, "receipts")).length === 4, "the receipts");

			assert.equal(h.recorder.sentMessages.length, 0);
			assert.deepEqual(readdirSync(join(h.inbox, "claimed")), [], "dropped letters are deleted");
			assert.deepEqual(takeReceipt(h.inbox, stranger.id), {
				id: stranger.id,
				verdict: "dropped",
				detail:
					"the sender is neither this agent's parent nor one of its children, and its message-from rule (parent, children) does not allow it",
			});
			assert.deepEqual(takeReceipt(h.inbox, oversized.id), {
				id: oversized.id,
				verdict: "dropped",
				detail: "the message is 2049 bytes; the limit is 2048 bytes (2 KiB)",
			});
			assert.deepEqual(takeReceipt(h.inbox, question.id), {
				id: question.id,
				verdict: "dropped",
				detail: "a question goes only from a child to its own parent",
			});
			assert.deepEqual(takeReceipt(h.inbox, "m-0badf00d"), {
				id: "m-0badf00d",
				verdict: "dropped",
				detail: "the letter could not be read",
			});
		} finally {
			h.stop();
		}
	});

	void it("drops at intake a letter whose envelope without the body is over 512 bytes, or whose reply_to is not a message id", async () => {
		const h = receiverHarness();
		h.start();

		try {
			const parent = letter().from;
			// The body never counts toward the envelope budget, and it is never cut.
			const body = "b".repeat(2048);
			const unnamed = letter({ body, from: { ...parent, name: "" } });
			const unnamedEnvelope = renderMessageEnvelope(unnamed, "/repo", { relation: "parent" });
			const baseBytes = Buffer.byteLength(unnamedEnvelope) - Buffer.byteLength(body);
			const atLimit = letter({ body, from: { ...parent, name: "n".repeat(512 - baseBytes) } });
			const overLimit = letter({ from: { ...parent, name: "n".repeat(513 - baseBytes) } });
			// As many characters as atLimit's metadata, but two bytes each in the name.
			const multibyte = letter({ from: { ...parent, name: "é".repeat(512 - baseBytes) } });
			const farFolder = letter({ from: { ...parent, cwd: `/${"d".repeat(600)}` } });
			const badReply = letter({ replyTo: "x".repeat(10_000) });

			for (const sent of [atLimit, overLimit, multibyte, farFolder, badReply]) writeLetter(h.inbox, sent);
			const receipts = join(h.inbox, "receipts");
			await waitFor(() => existsSync(receipts) && readdirSync(receipts).length === 5, "the receipts");

			assert.equal(takeReceipt(h.inbox, atLimit.id)?.verdict, "accepted");
			assert.equal(h.recorder.sentMessages.length, 1);
			assert.ok(textOf(h.recorder.sentMessages[0].message.content).includes(`\n\n${body}\n\n`));
			assert.deepEqual(takeReceipt(h.inbox, overLimit.id), {
				id: overLimit.id,
				verdict: "dropped",
				detail: "the envelope without the body is 513 bytes; the limit is 512 bytes",
			});
			assert.deepEqual(takeReceipt(h.inbox, multibyte.id), {
				id: multibyte.id,
				verdict: "dropped",
				detail: `the envelope without the body is ${512 + (512 - baseBytes)} bytes; the limit is 512 bytes`,
			});
			assert.match(
				takeReceipt(h.inbox, farFolder.id)?.detail ?? "",
				/^the envelope without the body is \d+ bytes; the limit is 512 bytes$/,
			);
			assert.deepEqual(takeReceipt(h.inbox, badReply.id), {
				id: badReply.id,
				verdict: "dropped",
				detail: "its reply_to is not a message id (m- and 8 hex digits)",
			});
			assert.deepEqual(readdirSync(join(h.inbox, "claimed")).length, 1, "only the accepted letter stays claimed");
		} finally {
			h.stop();
		}
	});

	void it("drops every letter when the launch named no parent inbox", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const h = receiverHarness({ env: { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: "" } });
		h.start();

		try {
			const sent = letter();
			writeLetter(inboxPathForSession(sessionFile), sent);
			await waitFor(() => existsSync(join(inboxPathForSession(sessionFile), "receipts")), "the receipt");
			assert.equal(takeReceipt(inboxPathForSession(sessionFile), sent.id)?.verdict, "dropped");
		} finally {
			h.stop();
		}
	});

	void it("deletes a claimed letter only once the transcript records its id in a custom message's details", async () => {
		const h = receiverHarness();
		h.start();

		try {
			const sent = letter();
			writeLetter(h.inbox, sent);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the delivery");
			const claimed = join(h.inbox, "claimed", readdirSync(join(h.inbox, "claimed"))[0]);

			// Quoting the id in text is not a record of the letter.
			writeFileSync(
				h.sessionFile,
				`${JSON.stringify({ type: "message", message: { role: "user", content: sent.id } })}\n`,
			);
			h.recorder.emit(turnEndEvent({ role: "user", content: "x", timestamp: 1 }), h.ctx);
			await sleep(FAST_POLL_MS * 3);
			assert.ok(existsSync(claimed), "an unrecorded letter stays claimed");

			appendFileSync(h.sessionFile, `${JSON.stringify(recordedEntry(sent.id))}\n`);
			h.recorder.emit(turnEndEvent({ role: "user", content: "x", timestamp: 1 }), h.ctx);
			assert.equal(existsSync(claimed), false);
		} finally {
			h.stop();
		}
	});

	void it("drains the inbox once before a print-mode run settles and leaves later letters queued", async () => {
		const h = receiverHarness({ mode: "print", pollIntervalMs: FAST_POLL_MS });
		h.setIdle(false);
		h.start();

		try {
			// A letter that arrives while the model streams is already shown as a steer.
			const early = letter();
			writeLetter(h.inbox, early);
			await waitFor(() => h.recorder.sentMessages.length === 1, "the early steer");

			// Letters that arrive between the last poll and the settle are drained into the boundary.
			const [closing] = await h.recorder.emitAndCollect(beforeSettleEvent(), h.ctx);
			assert.equal(closing, undefined, "nothing waits: the settle goes on");

			const late = letter({ kind: "request" });
			writeLetter(h.inbox, late);
			await sleep(FAST_POLL_MS * 4);
			assert.equal(h.recorder.sentMessages.length, 1, "after the cutoff no letter is claimed");
			assert.equal(readdirSync(h.inbox).filter((name) => name.endsWith(".json")).length, 1);

			const [again] = await h.recorder.emitAndCollect(beforeSettleEvent(), h.ctx);
			assert.equal(again, undefined, "the cutoff drains only once");
		} finally {
			h.stop();
		}
	});

	void it("returns the letters it drains at the cutoff as entries and asks for one more request", async () => {
		const h = receiverHarness({ mode: "print", pollIntervalMs: NO_POLL_MS });
		h.setIdle(false);
		h.start();

		try {
			const closingLetter = letter({ kind: "request", body: "Also report the test command." });
			// The handler runs in this same tick, before the watcher can report the new file.
			writeLetter(h.inbox, closingLetter);
			const [result] = await h.recorder.emitAndCollect(beforeSettleEvent(), h.ctx);

			assert.equal(result?.continue, true);
			assert.equal(result?.entries?.length, 1);
			const [entry] = result?.entries ?? [];
			assert.ok(entry.type === "custom_message");
			assert.equal(entry.customType, "subagent_message");
			assert.equal(entry.display, true);
			assert.ok(textOf(entry.content).includes("Also report the test command."));
			assert.deepEqual(entry.details, {
				letterId: closingLetter.id,
				kind: "request",
				relation: "parent",
				from: { name: "root", agent: "" },
				replyTo: undefined,
			});
			await sleep(FAST_POLL_MS * 3);
			assert.equal(h.recorder.sentMessages.length, 0, "the letter is shown once, in the boundary");
			assert.equal(takeReceipt(h.inbox, closingLetter.id)?.detail, "finishing; it reads this before its run ends");
		} finally {
			h.stop();
		}
	});

	void it("keeps the entries earlier handlers drafted at the cutoff boundary", async () => {
		const h = receiverHarness({ mode: "print", pollIntervalMs: NO_POLL_MS });
		h.setIdle(false);
		h.start();

		try {
			const earlier: SessionBoundaryDraft = {
				type: "custom_message",
				customType: "another_extension",
				content: "drafted by an extension that runs first",
				display: false,
			};

			const closingLetter = letter();
			writeLetter(h.inbox, closingLetter);
			const incoming = [earlier];
			const [result] = await h.recorder.emitAndCollect(beforeSettleEvent(incoming), h.ctx);
			// Pi 1.4.0 emitBoundary (dist/core/extensions/runner.js): a handler's entries replace the accumulated list.
			const committed = result?.entries ?? incoming;

			assert.equal(committed.length, 2);
			assert.deepEqual(committed[0], earlier);
			const [, drained] = committed;
			assert.ok(drained.type === "custom_message");
			assert.deepEqual(drained.details, {
				letterId: closingLetter.id,
				kind: "note",
				relation: "parent",
				from: { name: "root", agent: "" },
				replyTo: undefined,
			});
		} finally {
			h.stop();
		}
	});

	void it("ignores the cutoff in an interactive child", async () => {
		const h = receiverHarness({ pollIntervalMs: NO_POLL_MS });
		h.start();

		try {
			const [result] = await h.recorder.emitAndCollect(beforeSettleEvent(), h.ctx);
			assert.equal(result, undefined);
			writeLetter(h.inbox, letter());
			await waitFor(() => h.recorder.sentMessages.length === 1, "the watcher after the settle");
		} finally {
			h.stop();
		}
	});

	void it("stops claiming at session shutdown", async () => {
		const h = receiverHarness();
		h.start();
		h.stop();

		writeLetter(h.inbox, letter());
		await sleep(FAST_POLL_MS * 4);
		assert.equal(h.recorder.sentMessages.length, 0);
	});

	void it("keeps one consumer when a reloaded runtime starts without the old one's shutdown", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const env = { PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX };
		const first = receiverHarness({ env });
		const second = receiverHarness({ env });
		first.start();
		second.start();

		try {
			writeLetter(inboxPathForSession(sessionFile), letter());
			await waitFor(() => second.recorder.sentMessages.length === 1, "the new runtime");
			await sleep(FAST_POLL_MS * 3);
			assert.equal(first.recorder.sentMessages.length, 0, "the replaced runtime claims nothing");
		} finally {
			second.stop();
			first.stop();
		}
	});

	void it("installs nothing when messaging is off, outside a subagent, or in a verifier attempt", () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		writeFileSync(`${sessionFile}.vf-attempt`, "{}");

		for (const env of [
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_DISABLE_MESSAGING: "1" },
			{ PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX },
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX },
		]) {
			const recorder = new ExtensionRecorder();
			installMessageReceiver(recorder.api, env, { pollIntervalMs: FAST_POLL_MS });
			assert.deepEqual([...recorder.handlers.keys()], [], JSON.stringify(env));
		}

		assert.equal(existsSync(inboxPathForSession(sessionFile)), false, "a verifier attempt has no inbox");
	});
	// ADR 0006, "Rules in agent files": the receiver's own message-from, from its launch, decides at intake.
	void it("accepts or drops a letter from its parent by the message-from rule its launch passed", async () => {
		const cases: Array<[rule: string, parentAgent: string, verdict: "accepted" | "dropped"]> = [
			["children", "", "dropped"],
			["-parent", "", "dropped"],
			["-children", "", "accepted"],
			["ancestors", "", "accepted"],
			["root", "", "accepted"],
			["all, -root", "", "dropped"],
			["parent:worker", "worker", "accepted"],
			// The top-level session has no agent file, and a subagent parent is not the top-level session.
			["parent:worker", "", "dropped"],
			["root", "worker", "dropped"],
			["none", "", "dropped"],
		];

		for (const [rule, parentAgent, verdict] of cases) {
			const h = receiverHarness({ messageFrom: rule });
			h.start();

			try {
				const sent = letter({ from: { inbox: PARENT_INBOX, name: "p", agent: parentAgent, cwd: "/repo" } });
				writeLetter(h.inbox, sent);
				let receipt: ReturnType<typeof takeReceipt>;
				// One receiver at a time: each case needs its own launch environment.
				// oxlint-disable-next-line no-await-in-loop
				await waitFor(() => (receipt = takeReceipt(h.inbox, sent.id)) !== undefined, `the receipt under ${rule}`);

				assert.equal(receipt?.verdict, verdict, `${rule} from ${parentAgent || "the top-level session"}`);
				assert.equal(h.recorder.sentMessages.length, verdict === "accepted" ? 1 : 0, rule);

				if (verdict === "dropped") {
					assert.equal(receipt?.detail, `its message-from rule (${rule}) does not allow its parent`);
				}
			} finally {
				h.stop();
			}
		}
	});

	// Until the tree directory exists (ticket 12) the receiver can place only its parent; anyone else matches no selector.
	void it("drops a letter from a member it cannot place, even under message-from: all", async () => {
		const h = receiverHarness({ messageFrom: "all" });
		h.start();

		try {
			const sibling = letter({
				from: { inbox: "/sessions/sibling.jsonl.inbox", name: "s", agent: "worker", cwd: "/" },
			});

			writeLetter(h.inbox, sibling);
			let receipt: ReturnType<typeof takeReceipt>;
			await waitFor(() => (receipt = takeReceipt(h.inbox, sibling.id)) !== undefined, "the receipt");

			assert.deepEqual(receipt, {
				id: sibling.id,
				verdict: "dropped",
				detail:
					"the sender is neither this agent's parent nor one of its children, and its message-from rule (all) does not allow it",
			});
		} finally {
			h.stop();
		}
	});
});
