import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { installMessageReceiver } from "../message-receiver.ts";
import { outgoingMessageRefusal, sendLetter } from "../message-sender.ts";
import { claimLetter, inboxPathForSession, type LetterSender, listPendingLetters, writeReceipt } from "../inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { sessionShutdownEvent, sessionStartEvent } from "../../../test/support/extension-events.ts";

const SENDER: LetterSender = { inbox: "/s/root.jsonl.inbox", name: "root", agent: "", cwd: "/repo" };

const SHORT_WAIT = { timeoutMs: 150 };

const RECEIPT_WAIT = { timeoutMs: 2000 };

function freezeReceiptDeadline(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
}

void describe("sending a letter to a child (ADR 0006, Receipts)", () => {
	void it("lets an interrupt go only to the sender's own child (plan section 4)", () => {
		const interrupt = { kind: "interrupt" as const, body: "Stop.", replyTo: undefined };

		assert.equal(outgoingMessageRefusal(interrupt, "child"), undefined);

		for (const relation of ["parent", "other"] as const) {
			assert.equal(
				outgoingMessageRefusal(interrupt, relation),
				'Refused: an interrupt goes only from a parent to its own child. Use kind "request" instead.',
			);
		}
	});

	void it("lets a question to the parent pass, and refuses one to any other member", () => {
		const question = { kind: "question" as const, body: "?", replyTo: undefined };

		assert.equal(outgoingMessageRefusal(question, "parent"), undefined);

		for (const relation of ["child", "other"] as const) {
			assert.equal(
				outgoingMessageRefusal(question, relation),
				'Refused: a question goes only from a child to its own parent. Use kind "request" to ask for an answer.',
			);
		}
	});

	void it("refuses before writing a reply_to that is not a message id", () => {
		assert.equal(
			outgoingMessageRefusal({ kind: "note", body: "ok", replyTo: "x".repeat(10_000) }, "child"),
			"Refused: reply_to must be the id of a message, such as m-1a2b3c4d.",
		);
		assert.equal(
			outgoingMessageRefusal({ kind: "note", body: "ok", replyTo: "m-1A2B3C4D" }, "child"),
			"Refused: reply_to must be the id of a message, such as m-1a2b3c4d.",
		);
		assert.equal(outgoingMessageRefusal({ kind: "note", body: "ok", replyTo: "m-1a2b3c4d" }, "child"), undefined);
	});

	void it("reports accepted with the state the child's receiver names", async (t) => {
		freezeReceiptDeadline(t);
		const sessionFile = join(createTestDir(), "child.jsonl");
		const recorder = new ExtensionRecorder();
		installMessageReceiver(
			recorder.api,
			{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: SENDER.inbox },
			{ pollIntervalMs: 20 },
		);

		const ctx = extensionContext({
			mode: "print",
			hasUI: false,
			cwd: "/repo",
			isIdle: () => false,
			signal: new AbortController().signal,
		});

		recorder.emit(sessionStartEvent(), ctx);
		recorder.emit({ type: "agent_start" }, ctx);

		try {
			const receipt = await sendLetter(
				{ label: "scout", inbox: inboxPathForSession(sessionFile) },
				SENDER,
				{ kind: "note", body: "Use v2.", replyTo: undefined },
				RECEIPT_WAIT,
			);

			assert.equal(receipt.verdict, "accepted");
			assert.match(receipt.messageId, /^m-[0-9a-f]{8}$/);
			assert.equal(receipt.text, `Accepted by scout (working). Message id: ${receipt.messageId}.`);
			assert.equal(recorder.sentMessages.length, 1);
			assert.deepEqual(readdirSync(join(inboxPathForSession(sessionFile), "receipts")), [], "the receipt is taken");
		} finally {
			recorder.emit(sessionShutdownEvent(), ctx);
		}
	});

	void it("reports dropped with the receiver's reason", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const inbox = inboxPathForSession(sessionFile);

		const sending = sendLetter(
			{ label: "scout", inbox: inboxPathForSession(sessionFile) },
			SENDER,
			{ kind: "note", body: "x", replyTo: undefined },
			RECEIPT_WAIT,
		);

		const claimed = claimLetter(inbox, listPendingLetters(inbox)[0]);
		assert.ok(claimed);
		writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: "a rule refused it" });

		assert.deepEqual(await sending, {
			verdict: "dropped",
			messageId: claimed.id,
			text: "Dropped by scout: a rule refused it.",
			reason: "a rule refused it",
		});
	});

	void it("reports queued when no receiver claims the letter in time, and leaves the letter waiting", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");

		const receipt = await sendLetter(
			{ label: "scout", inbox: inboxPathForSession(sessionFile) },
			SENDER,
			{ kind: "request", body: "x", replyTo: "m-00000001" },
			SHORT_WAIT,
		);

		assert.equal(receipt.verdict, "queued");
		assert.equal(receipt.text, `Queued for scout: no receipt yet. Message id: ${receipt.messageId}.`);
		assert.equal(listPendingLetters(inboxPathForSession(sessionFile)).length, 1);
	});

	void it("stops waiting when the tool call is aborted", async () => {
		const sessionFile = join(createTestDir(), "child.jsonl");
		const controller = new AbortController();

		const sending = sendLetter(
			{ label: "scout", inbox: inboxPathForSession(sessionFile) },
			SENDER,
			{ kind: "note", body: "x", replyTo: undefined },
			{
				timeoutMs: 60_000,
				signal: controller.signal,
			},
		);

		controller.abort();

		assert.equal((await sending).verdict, "queued");
		assert.equal(existsSync(inboxPathForSession(sessionFile)), true);
	});
});
