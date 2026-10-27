import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cleanupNoSessionSessionFile } from "../../src/launch/prep.ts";
import { createLetterId, inboxPathForSession, writeLetter } from "../../src/session/inbox.ts";
import { assert, createTestDir, describe, it } from "../support/index.ts";

/**
 * The parent's cleanup after a `no-session` child ends: its temporary session
 * path and the inbox beside it (ADR 0006, "Session without a file"). The
 * child removes its own inbox when it quits; this covers a child that never
 * reached its shutdown (a kill, a crash), ran with messaging off, or was
 * written to after it quit.
 */

function childWithLetter() {
	const sessionFile = join(createTestDir(), "child.jsonl");
	writeFileSync(sessionFile, "");
	const inbox = inboxPathForSession(sessionFile);
	writeLetter(inbox, {
		id: createLetterId(),
		kind: "note",
		body: "Message text.",
		replyTo: undefined,
		sentAt: Date.now(),
		from: { inbox: "/p.jsonl.inbox", name: "root", agent: "", cwd: "/" },
	});

	return { sessionFile, inbox };
}

void describe("cleanup of a no-session child's files", () => {
	void it("removes the temporary session path and the inbox with its letters", () => {
		const { sessionFile, inbox } = childWithLetter();

		cleanupNoSessionSessionFile({ noSession: true, sessionFile });

		assert.equal(existsSync(sessionFile), false);
		assert.equal(existsSync(inbox), false, "message text stayed on disk after the child ended");
	});

	void it("removes the inbox also when the session path is already gone", () => {
		const { sessionFile, inbox } = childWithLetter();
		cleanupNoSessionSessionFile({ noSession: true, sessionFile });
		writeLetter(inbox, {
			id: createLetterId(),
			kind: "note",
			body: "Written after the child quit.",
			replyTo: undefined,
			sentAt: Date.now(),
			from: { inbox: "/p.jsonl.inbox", name: "root", agent: "", cwd: "/" },
		});

		cleanupNoSessionSessionFile({ noSession: true, sessionFile });

		assert.equal(existsSync(inbox), false);
	});

	void it("leaves a persisted child's session file and inbox for a resume", () => {
		const { sessionFile, inbox } = childWithLetter();

		cleanupNoSessionSessionFile({ noSession: false, sessionFile });

		assert.equal(existsSync(sessionFile), true);
		assert.equal(existsSync(inbox), true);
	});
});
