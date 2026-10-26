import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureInbox, inboxPathForSession } from "../session/inbox.ts";

/**
 * The inbox a session's children write to (ADR 0006, "Parent inbox" and
 * "Session without a file"): the value of `PI_SUBAGENT_PARENT_INBOX` that
 * every launch, resume and timeout wrap-up restart passes, and the identity
 * the session's own letters carry.
 *
 * - A subagent's inbox sits beside `PI_SUBAGENT_SESSION`, where its own
 *   receiver (`src/tools/subagent-done.ts`) reads, also when Pi reports no
 *   session file (a `no-session` subagent).
 * - A top-level session's inbox sits beside its session file.
 * - A top-level session without a session file (`pi --no-session`) gets a
 *   private temporary inbox under `os.tmpdir()`, one per process, created
 *   with mode 0700 when its receiver starts and removed when the process
 *   quits. It cannot receive after the process exits.
 *
 * Opening the inbox for a child also starts the top-level session's receiver
 * the first time (`src/tools/parent-messaging.ts`): a session that never
 * launches a child watches no folder.
 */

const TEMPORARY_INBOX_PREFIX = "pi-subagents-inbox-";

const TEMPORARY_INBOX_RANDOM_BYTES = 8;

const PRIVATE_FOLDER_MODE = 0o700;

/** Per process, kept across `/reload`: children launched before a reload still write to the same inbox. */
interface ParentInboxSlot {
	/** The private inbox of a top-level session without a session file; chosen once per process. */
	temporaryInbox: string | undefined;
	/** True once this process created its temporary inbox. */
	temporaryInboxCreated: boolean;
	/** True once a child was given this session's inbox: from then on the receiver runs, also after a reload. */
	receiverWanted: boolean;
	/** Starts the current runtime's receiver; only the runtime between its session start and shutdown sets it. */
	startReceiver: (() => void) | undefined;
}

declare global {
	/** Versioned like `piSubagentsMessageReceiverV1`: the runtimes before and after a reload share it. */
	var piSubagentsParentInboxV1: ParentInboxSlot | undefined;
}

export function parentInboxSlot(): ParentInboxSlot {
	return (globalThis.piSubagentsParentInboxV1 ??= {
		temporaryInbox: undefined,
		temporaryInboxCreated: false,
		receiverWanted: false,
		startReceiver: undefined,
	});
}

/** The temporary inbox path of this process; nothing is created until the receiver starts. */
function temporaryInboxPath(): string {
	const slot = parentInboxSlot();
	slot.temporaryInbox ??= join(
		tmpdir(),
		`${TEMPORARY_INBOX_PREFIX}${process.pid}-${randomBytes(TEMPORARY_INBOX_RANDOM_BYTES).toString("hex")}`,
	);

	return slot.temporaryInbox;
}

/** This session's own inbox; `sessionFile` is what Pi reports for the current session. */
export function ownInboxPath(sessionFile: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string {
	if (env.PI_SUBAGENT_SESSION) return inboxPathForSession(env.PI_SUBAGENT_SESSION);

	return sessionFile ? inboxPathForSession(sessionFile) : temporaryInboxPath();
}

/**
 * Create a top-level session's inbox before its receiver watches it. The
 * temporary inbox is created once per process, mode 0700, and must not exist
 * yet: a folder someone else created first is refused rather than read.
 */
export function prepareParentInbox(inbox: string): void {
	const slot = parentInboxSlot();

	if (inbox !== slot.temporaryInbox) {
		ensureInbox(inbox);

		return;
	}

	if (slot.temporaryInboxCreated) return;
	mkdirSync(inbox, { mode: PRIVATE_FOLDER_MODE });
	slot.temporaryInboxCreated = true;
}

/** Remove the temporary inbox with every letter in it; the process is quitting. */
export function removeTemporaryInbox(): void {
	const slot = parentInboxSlot();

	if (slot.temporaryInbox && slot.temporaryInboxCreated) rmSync(slot.temporaryInbox, { recursive: true, force: true });
	slot.temporaryInbox = undefined;
	slot.temporaryInboxCreated = false;
	slot.receiverWanted = false;
}

/**
 * The `PI_SUBAGENT_PARENT_INBOX` for a child this session launches or
 * resumes, and the start of this session's receiver when it is not running
 * yet.
 */
export function openParentInbox(sessionFile: string | null | undefined, env: NodeJS.ProcessEnv = process.env): string {
	const inbox = ownInboxPath(sessionFile, env);
	const slot = parentInboxSlot();
	slot.receiverWanted = true;
	slot.startReceiver?.();

	return inbox;
}
