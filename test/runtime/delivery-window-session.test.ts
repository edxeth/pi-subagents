import { SessionManager } from "@earendil-works/pi-coding-agent";
import { windowSpent } from "../../src/runtime/delivery-window.ts";
import { inFlightRefusal } from "../../src/runtime/in-flight-letters.ts";
import { countUnreadFrom, listPendingLetters, writeLetter } from "../../src/session/inbox.ts";
import { letterIdsInSession } from "../../src/session/inbox-transcript.ts";
import type { TestContext } from "node:test";
import { describe, it, assert } from "../support/index.ts";
import { receiverSdkSession } from "../support/receiver-sdk-session.ts";
import { assistantMessage } from "../tools/agent-loop-messages.ts";
import {
	FAST_POLL_MS,
	letter,
	NO_POLL_MS,
	PARENT_INBOX,
	textOf,
	waitFor,
} from "../support/message-receiver-harness.ts";

const REQUEST_BOUND_BYTES = 8192 + 2560;

function controlPolls(t: TestContext) {
	t.mock.timers.enable({ apis: ["setInterval"] });

	return () => t.mock.timers.tick(FAST_POLL_MS);
}

async function waitFirstWindowClaimed(inbox: string, poll: () => void) {
	await waitFor(() => {
		poll();

		return listPendingLetters(inbox).length < 20;
	}, "the first window claimed");
}

function fourNotes(inbox: string, batch: number) {
	for (let index = 0; index < 4; index += 1) {
		writeLetter(
			inbox,
			letter({ body: `batch ${batch} item ${index} ${"x".repeat(2000)}`, sentAt: Date.now() + index }),
		);
	}
}

function lettersSinceAnswer(messages: ReturnType<SessionManager["buildSessionContext"]>["messages"]) {
	let bytes = 0;

	for (const message of messages) {
		if (message.role === "assistant") bytes = 0;
		else if (message.role === "custom" && message.customType === "subagent_message") {
			bytes += Buffer.byteLength(textOf(message.content));
		}
	}

	return bytes;
}

function fill(inbox: string) {
	for (let index = 0; index < 20; index += 1) {
		writeLetter(inbox, letter({ body: `item ${index} ${"x".repeat(2000)}`, sentAt: Date.now() + index }));
	}
}

function maxBytesBetweenRequests(
	entries: ReadonlyArray<{ type: string; customType?: string; content?: unknown; message?: { role: string } }>,
) {
	let bytes = 0;
	let max = 0;

	for (const entry of entries) {
		if (entry.type === "custom_message" && entry.customType === "subagent_message")
			bytes += Buffer.byteLength(String(entry.content));

		if (entry.type === "message" && entry.message?.role === "assistant") {
			max = Math.max(max, bytes);
			bytes = 0;
		}
	}

	return Math.max(max, bytes);
}

void describe("one model request holds at most one delivery window (real Pi session)", () => {
	void it("under steeringMode all, with another extension's turn_end handler during which the receiver polls", async (t) => {
		const poll = controlPolls(t);

		const h = await receiverSdkSession(t, {
			persisted: true,
			pollIntervalMs: FAST_POLL_MS,
			after: [
				(pi) => {
					pi.on("turn_end", () => {
						poll();
					});
				},
			],
		});

		h.session.setSteeringMode("all");
		h.holdReplies();
		const run = h.session.prompt("work");
		await waitFor(() => h.replies === 1, "the first request");
		fill(h.inbox);
		await waitFirstWindowClaimed(h.inbox, poll);
		h.releaseReplies();
		await run;

		const entries = h.session.sessionManager.getEntries();
		assert.ok(maxBytesBetweenRequests(entries) <= REQUEST_BOUND_BYTES);
		assert.equal(entries.filter((entry) => entry.type === "custom_message").length, 20);
		assert.equal(listPendingLetters(h.inbox).length, 0);
	});

	void it("on the first request after a crash, claimed letters shown again included", async (t) => {
		const poll = controlPolls(t);
		const h = await receiverSdkSession(t, { persisted: true, pollIntervalMs: FAST_POLL_MS });
		h.holdReplies();
		void h.session.prompt("work");
		await waitFor(() => h.replies === 1, "the first request");
		fill(h.inbox);
		await waitFirstWindowClaimed(h.inbox, poll);
		await h.crash();

		const resumed = await receiverSdkSession(t, { persisted: true, dir: h.dir, pollIntervalMs: FAST_POLL_MS });

		assert.ok(maxBytesBetweenRequests(resumed.session.sessionManager.getEntries()) <= REQUEST_BOUND_BYTES);
	});
	void it("on the first request of a run, with another extension's turn_start handler during which the receiver polls", async (t) => {
		const poll = controlPolls(t);

		const h = await receiverSdkSession(t, {
			persisted: true,
			pollIntervalMs: FAST_POLL_MS,
			after: [
				(pi) => {
					pi.on("turn_start", () => {
						poll();
					});
				},
			],
		});

		h.session.setSteeringMode("all");
		fill(h.inbox);
		await waitFirstWindowClaimed(h.inbox, poll);
		await h.session.prompt("read the notes");

		assert.ok(maxBytesBetweenRequests(h.session.sessionManager.getEntries()) <= REQUEST_BOUND_BYTES);
	});

	void it("on the first request after a crash with queued steers of several turns", async (t) => {
		const poll = controlPolls(t);
		let turnStarts = 0;
		let holdSecondReply: (() => void) | undefined;

		const h = await receiverSdkSession(t, {
			persisted: true,
			pollIntervalMs: FAST_POLL_MS,
			after: [
				(pi) => {
					pi.on("turn_start", () => {
						turnStarts += 1;

						if (turnStarts === 2) {
							holdSecondReply?.();
							poll();
						}
					});
				},
			],
		});

		holdSecondReply = () => h.holdReplies();
		h.holdReplies();
		void h.session.prompt("work");
		await waitFor(() => h.replies === 1, "the first request");
		fill(h.inbox);
		await waitFirstWindowClaimed(h.inbox, poll);
		h.releaseReplies();
		await waitFor(() => h.replies === 2, "the second, held request");
		poll();
		const recorded = new Set(h.letterIdsInFile());
		await h.crash();

		const resumed = await receiverSdkSession(t, { persisted: true, dir: h.dir, pollIntervalMs: FAST_POLL_MS });

		let shownAgainBytes = 0;

		for (const entry of resumed.session.sessionManager.getEntries()) {
			if (entry.type !== "custom_message" || entry.customType !== "subagent_message") continue;
			const [id] = letterIdsInSession([entry], "subagent_message");

			if (id !== undefined && !recorded.has(id)) shownAgainBytes += Buffer.byteLength(textOf(entry.content));
		}

		assert.ok(shownAgainBytes <= REQUEST_BOUND_BYTES, `${shownAgainBytes} bytes shown again`);
	});
});

void describe("the window counts what the next request holds in Pi's projection", () => {
	void it("after the operator navigates back past the model's last answer", async (t) => {
		const poll = controlPolls(t);
		const h = await receiverSdkSession(t, { persisted: true, pollIntervalMs: FAST_POLL_MS });
		await h.session.prompt("initial task");
		fourNotes(h.inbox, 1);
		await waitFor(() => h.letterIdsInSession().length === 4, "the first four notes");
		await h.session.prompt("read these notes");

		const answered = h.session.sessionManager
			.getEntries()
			.find(
				(entry) =>
					entry.type === "message" &&
					entry.message.role === "user" &&
					textOf(entry.message.content).includes("read these notes"),
			);

		assert.ok(answered);
		assert.equal((await h.session.navigateTree(answered.id, { summarize: false })).cancelled, false);

		fourNotes(h.inbox, 2);
		poll();

		assert.ok(lettersSinceAnswer(h.session.sessionManager.buildSessionContext().messages) <= REQUEST_BOUND_BYTES);
	});

	void it("after a failed attempt that Pi's retry leaves out of the context", () => {
		const session = SessionManager.inMemory("/repo");
		const notes = Array.from({ length: 4 }, (_, index) => `note ${index} ${"x".repeat(2000)}`);

		for (const [index, note] of notes.entries()) {
			session.appendCustomMessageEntry("subagent_message", note, true, { letterId: `l${index}` });
		}

		const failed = session.appendMessage(assistantMessage("error", "overloaded"));
		session.appendContextEdit(failed, null);

		assert.equal(
			windowSpent(session, "subagent_message", new Map()),
			notes.reduce((sum, note) => sum + Buffer.byteLength(note), 0),
		);
	});
});

void describe("a receiver whose session has no file frees held letters for their sender", () => {
	void it("while idle, in the drain that shows them, without waiting for a settle or a poll", async (t) => {
		const h = await receiverSdkSession(t, { pollIntervalMs: NO_POLL_MS });
		await h.session.prompt("initial task");

		for (let index = 0; index < 4; index += 1) writeLetter(h.inbox, letter({ body: `note ${index}` }));
		await waitFor(() => h.letterIdsInSession().length === 4, "four notes held");

		assert.equal(countUnreadFrom(h.inbox, PARENT_INBOX), 0);
		assert.equal(
			inFlightRefusal(
				{ inbox: h.inbox, label: "child" },
				"child",
				{ kind: "request", replyTo: undefined },
				PARENT_INBOX,
			),
			undefined,
		);
	});
});
