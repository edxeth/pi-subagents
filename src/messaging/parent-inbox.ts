import { childSessionFile } from "../launch/child-launch-env.ts";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureInbox, inboxPathForSession } from "./inbox.ts";

const TEMPORARY_INBOX_PREFIX = "pi-subagents-inbox-";

const TEMPORARY_INBOX_RANDOM_BYTES = 8;

const PRIVATE_FOLDER_MODE = 0o700;

interface ParentInboxSlot {
	temporaryInbox: string | undefined;
	temporaryInboxCreated: boolean;
	receiverWanted: boolean;
	startReceiver: (() => void) | undefined;
}

declare global {
	var piSubagentsParentInboxV1: ParentInboxSlot | undefined;
}

export function parentInboxSlot() {
	return (globalThis.piSubagentsParentInboxV1 ??= {
		temporaryInbox: undefined,
		temporaryInboxCreated: false,
		receiverWanted: false,
		startReceiver: undefined,
	});
}

function temporaryInboxPath() {
	const slot = parentInboxSlot();
	slot.temporaryInbox ??= join(
		tmpdir(),
		`${TEMPORARY_INBOX_PREFIX}${process.pid}-${randomBytes(TEMPORARY_INBOX_RANDOM_BYTES).toString("hex")}`,
	);

	return slot.temporaryInbox;
}

export function ownInboxPath(sessionFile: string | null | undefined, env: NodeJS.ProcessEnv = process.env) {
	const ownSession = childSessionFile(env) ?? sessionFile;

	return ownSession ? inboxPathForSession(ownSession) : temporaryInboxPath();
}

export function prepareParentInbox(inbox: string) {
	const slot = parentInboxSlot();

	if (inbox !== slot.temporaryInbox) {
		ensureInbox(inbox);

		return;
	}

	if (slot.temporaryInboxCreated) return;
	mkdirSync(inbox, { mode: PRIVATE_FOLDER_MODE });
	slot.temporaryInboxCreated = true;
}

export function removeTemporaryInbox() {
	const slot = parentInboxSlot();

	if (slot.temporaryInbox && slot.temporaryInboxCreated) rmSync(slot.temporaryInbox, { recursive: true, force: true });
	slot.temporaryInbox = undefined;
	slot.temporaryInboxCreated = false;
	slot.receiverWanted = false;
}

export function openParentInbox(sessionFile: string | null | undefined, env: NodeJS.ProcessEnv = process.env) {
	const inbox = ownInboxPath(sessionFile, env);
	const slot = parentInboxSlot();
	slot.receiverWanted = true;
	slot.startReceiver?.();

	return inbox;
}

export function resetParentInboxForTest() {
	globalThis.piSubagentsParentInboxV1 = undefined;
}
