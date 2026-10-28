import { SessionManager } from "@earendil-works/pi-coding-agent";
import { windowSpent } from "../../src/runtime/delivery-window.ts";
import { inFlightRefusal } from "../../src/runtime/in-flight-letters.ts";
import { countUnreadFrom, listPendingLetters, writeLetter } from "../../src/session/inbox.ts";
import { letterIdsInSession } from "../../src/session/inbox-transcript.ts";
import { describe, it, assert } from "../support/index.ts";
import { receiverSdkSession } from "../support/receiver-sdk-session.ts";
import { assistantMessage } from "../tools/agent-loop-messages.ts";
import { letter, NO_POLL_MS, PARENT_INBOX, textOf, waitFor } from "../support/message-receiver-harness.ts";

/**
 * The delivery window against a real Pi session (ADR 0006, "Flow control";
 * found in review with the installed Pi 1.4.0): one model request never holds
 * more than one window of letters plus its last letter, also under
 * `steeringMode: all` with another extension's slow handler between Pi taking
 * its queued steers and the request (`turn_end`; `turn_start` on the first
 * turn of a run, which Pi emits before its first steer poll), and on the first
 * request after a crash, where claimed letters are shown again.
 */

/** One window (8 KiB) plus the last letter that may cross it (a maximum letter, about 2.5 KiB). */
const REQUEST_BOUND_BYTES = 8192 + 2560;

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function fourNotes(inbox: string, batch: number): void {
	for (let index = 0; index < 4; index += 1) {
		writeLetter(
			inbox,
			letter({ body: `batch ${batch} item ${index} ${"x".repeat(2000)}`, sentAt: Date.now() + index }),
		);
	}
}

/** The letter bytes after the last assistant message of a model context: what its next request adds. */
function lettersSinceAnswer(messages: ReturnType<SessionManager["buildSessionContext"]>["messages"]): number {
	let bytes = 0;

	for (const message of messages) {
		if (message.role === "assistant") bytes = 0;
		else if (message.role === "custom" && message.customType === "subagent_message") {
			bytes += Buffer.byteLength(textOf(message.content));
		}
	}

	return bytes;
}

function fill(inbox: string): void {
	for (let index = 0; index < 20; index += 1) {
		writeLetter(inbox, letter({ body: `item ${index} ${"x".repeat(2000)}`, sentAt: Date.now() + index }));
	}
}

/** The most letter bytes the session recorded between two assistant messages. */
function maxBytesBetweenRequests(
	entries: ReadonlyArray<{ type: string; customType?: string; content?: unknown; message?: { role: string } }>,
): number {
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
	void it("under steeringMode all, with another extension's slow turn_end handler", { timeout: 20_000 }, async (t) => {
		const h = await receiverSdkSession(t, {
			persisted: true,
			after: [
				(pi) => {
					pi.on("turn_end", async () => {
						await pause(150);
					});
				},
			],
		});

		h.session.setSteeringMode("all");
		h.holdReplies();
		const run = h.session.prompt("work");
		await waitFor(() => h.replies === 1, "the first request");
		fill(h.inbox);
		await pause(150);
		h.releaseReplies();
		await run;

		const entries = h.session.sessionManager.getEntries();
		assert.ok(maxBytesBetweenRequests(entries) <= REQUEST_BOUND_BYTES);
		// Each turn continues with the queued steers, so every letter arrives, one window per request.
		assert.equal(entries.filter((entry) => entry.type === "custom_message").length, 20);
		assert.equal(listPendingLetters(h.inbox).length, 0);
	});

	void it(
		"on the first request after a crash, claimed letters shown again included",
		{ timeout: 20_000 },
		async (t) => {
			const h = await receiverSdkSession(t, { persisted: true });
			h.holdReplies();
			void h.session.prompt("work");
			await waitFor(() => h.replies === 1, "the first request");
			fill(h.inbox);
			await pause(150);
			// The abandoned run never settles, as in the crash fixture of claimed-letter-recovery.test.ts.
			await h.crash();

			const resumed = await receiverSdkSession(t, { persisted: true, dir: h.dir });

			assert.ok(maxBytesBetweenRequests(resumed.session.sessionManager.getEntries()) <= REQUEST_BOUND_BYTES);
		},
	);
	void it(
		"on the first request of a run, with another extension's slow turn_start handler",
		{ timeout: 20_000 },
		async (t) => {
			const h = await receiverSdkSession(t, {
				persisted: true,
				after: [
					(pi) => {
						pi.on("turn_start", async () => {
							await pause(150);
						});
					},
				],
			});

			h.session.setSteeringMode("all");
			fill(h.inbox);
			await pause(150);
			await h.session.prompt("read the notes");

			assert.ok(maxBytesBetweenRequests(h.session.sessionManager.getEntries()) <= REQUEST_BOUND_BYTES);
		},
	);

	void it("on the first request after a crash with queued steers of several turns", { timeout: 20_000 }, async (t) => {
		let turnStarts = 0;
		let holdSecondReply: (() => void) | undefined;

		const h = await receiverSdkSession(t, {
			persisted: true,
			after: [
				(pi) => {
					pi.on("turn_start", async () => {
						turnStarts += 1;

						// The second turn's request is held and steers queue behind it, one per turn.
						if (turnStarts === 2) {
							holdSecondReply?.();
							await pause(150);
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
		await pause(150);
		h.releaseReplies();
		await waitFor(() => h.replies === 2, "the second, held request");
		await pause(150);
		const recorded = new Set(h.letterIdsInFile());
		await h.crash();

		const resumed = await receiverSdkSession(t, { persisted: true, dir: h.dir });

		let shownAgainBytes = 0;

		for (const entry of resumed.session.sessionManager.getEntries()) {
			if (entry.type !== "custom_message" || entry.customType !== "subagent_message") continue;
			const [id] = letterIdsInSession([entry], "subagent_message");

			if (id !== undefined && !recorded.has(id)) shownAgainBytes += Buffer.byteLength(textOf(entry.content));
		}

		assert.ok(shownAgainBytes <= REQUEST_BOUND_BYTES, `${shownAgainBytes} bytes shown again`);
	});
});

// Found in review: the next request is built from Pi's projection of the active branch, not from every entry.
void describe("the window counts what the next request holds in Pi's projection", () => {
	void it("after the operator navigates back past the model's last answer", { timeout: 20_000 }, async (t) => {
		const h = await receiverSdkSession(t, { persisted: true });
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
		// The active branch ends with the four notes again; the answer to them is on the branch left behind.
		assert.equal((await h.session.navigateTree(answered.id, { summarize: false })).cancelled, false);

		fourNotes(h.inbox, 2);
		await pause(150);

		assert.ok(lettersSinceAnswer(h.session.sessionManager.buildSessionContext().messages) <= REQUEST_BOUND_BYTES);
	});

	void it("after a failed attempt that Pi's retry leaves out of the context", () => {
		const session = SessionManager.inMemory("/repo");
		const notes = Array.from({ length: 4 }, (_, index) => `note ${index} ${"x".repeat(2000)}`);

		for (const [index, note] of notes.entries()) {
			session.appendCustomMessageEntry("subagent_message", note, true, { letterId: `l${index}` });
		}

		const failed = session.appendMessage(assistantMessage("error", "overloaded"));
		// What Pi's retry does (`AgentSession._omitRecoveryAttempt`): the retry request holds the four notes again.
		session.appendContextEdit(failed, null);

		assert.equal(
			windowSpent(session, "subagent_message", new Map()),
			notes.reduce((sum, note) => sum + Buffer.byteLength(note), 0),
		);
	});
});

// Found in review: a session without a file never records a letter on disk, so it must be deleted once the session
// holds it, or its sender's in-flight limit counts it as unread and refuses the request that would wake the receiver.
void describe("a receiver whose session has no file frees held letters for their sender", () => {
	void it(
		"while idle, in the drain that shows them, without waiting for a settle or a poll",
		{ timeout: 20_000 },
		async (t) => {
			// Only the folder watcher drains here: the 1 s backstop poll would leave the sender refused until it runs.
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
		},
	);
});
