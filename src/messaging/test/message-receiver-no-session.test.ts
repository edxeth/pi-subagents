import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { SessionManager, type SessionShutdownEvent } from "@earendil-works/pi-coding-agent";
import { installMessageReceiver } from "../message-receiver.ts";
import { inboxPathForSession, takeReceipt, writeLetter } from "../inbox.ts";
import { assert, createTestDir, describe, it } from "../../../test/support/index.ts";
import { ExtensionRecorder } from "../../../test/support/extension-recorder.ts";
import { extensionContext } from "../../../test/support/extension-context.ts";
import { letter, PARENT_INBOX, waitFor } from "../../../test/support/message-receiver-harness.ts";
import { sessionStartEvent } from "../../../test/support/extension-events.ts";

const FAST_POLL_MS = 20;

function child(persisted: boolean) {
	const sessionFile = join(createTestDir(), "child.jsonl");
	const recorder = new ExtensionRecorder();

	const sessionManager = persisted
		? SessionManager.open(sessionFile, dirname(sessionFile), "/repo")
		: SessionManager.inMemory("/repo");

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

async function claimOneAndQueueOne(h: ReturnType<typeof child>) {
	const claimed = letter({ body: "Claimed text." });
	writeLetter(h.inbox, claimed);
	await waitFor(() => takeReceipt(h.inbox, claimed.id) !== undefined, "the claim receipt");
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
