import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { SessionManager, type SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../../src/runtime/message-receiver.ts";
import { inboxPathForSession, takeReceipt, writeLetter } from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";
import { ExtensionRecorder } from "../support/extension-recorder.ts";
import { extensionContext } from "../support/extension-context.ts";
import { letter, PARENT_INBOX, waitFor } from "../support/message-receiver-harness.ts";
import { sessionStartEvent } from "../tools/extension-events.ts";

/**
 * ADR 0006, "Session without a file": a `no-session` child writes no
 * transcript, so a claimed letter dies with its process, and nobody can resume
 * the child. Its inbox sits beside its temporary session path, which the parent
 * deletes; the letters in it must not outlive the process (matrix defect D1).
 * A real no-session child runs on Pi's in-memory session manager, which reports
 * no session file.
 */

const FAST_POLL_MS = 20;

function child(persisted: boolean) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const recorder = new ExtensionRecorder();
	const sessionManager = SessionManager.inMemory("/repo");

	// A persisted child's Pi reports the file it was launched with (`--session <file>`).
	if (persisted) sessionManager.getSessionFile = () => sessionFile;
	installMessageReceiver(
		recorder.api,
		{ PI_SUBAGENT_SESSION: sessionFile, PI_SUBAGENT_PARENT_INBOX: PARENT_INBOX, PI_SUBAGENT_PARENT_AGENT: "" },
		{ pollIntervalMs: FAST_POLL_MS },
	);
	const ctx = extensionContext({ mode: "tui", cwd: "/repo", sessionManager });
	recorder.emit(sessionStartEvent(), ctx);

	return {
		recorder,
		ctx,
		inbox: inboxPathForSession(sessionFile),
		shutdown: (reason: SessionShutdownEvent["reason"]) => recorder.emit({ type: "session_shutdown", reason }, ctx),
	};
}

/** Claim one note, then queue a second that nobody claims before the shutdown. */
async function claimOneAndQueueOne(h: ReturnType<typeof child>) {
	const claimed = letter({ body: "Claimed text." });
	writeLetter(h.inbox, claimed);
	await waitFor(() => takeReceipt(h.inbox, claimed.id) !== undefined, "the claim receipt");
	// The watcher fires asynchronously, so this letter is still pending when the shutdown runs below.
	writeLetter(h.inbox, letter({ body: "Unclaimed text." }));
}

void describe("a no-session child's inbox at the end of its process (ADR 0006, Session without a file)", () => {
	void it("removes the inbox with its claimed and unclaimed letters when the process quits", async () => {
		const h = child(false);
		await claimOneAndQueueOne(h);
		assert.equal(readdirSync(join(h.inbox, "claimed")).length, 1, "the claimed letter waits for a transcript");

		h.shutdown("quit");

		assert.equal(existsSync(h.inbox), false, "message text stayed on disk after the process ended");
	});

	void it("keeps the inbox across /reload, where the process and its receiver go on", async () => {
		const h = child(false);
		await claimOneAndQueueOne(h);

		h.shutdown("reload");

		assert.equal(readdirSync(join(h.inbox, "claimed")).length, 1);
	});

	void it("keeps a persisted child's inbox at quit: its claimed letter waits for the transcript or a resume", async () => {
		const h = child(true);
		await claimOneAndQueueOne(h);

		h.shutdown("quit");

		assert.equal(readdirSync(join(h.inbox, "claimed")).length, 1);
		assert.equal(readdirSync(h.inbox).filter((name) => name.endsWith(".json")).length, 1);
	});
});
