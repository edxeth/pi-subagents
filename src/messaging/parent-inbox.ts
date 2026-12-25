import { childSessionFile } from "../launch-contract/child-launch-env.ts";
import { mkdirSync, rmSync } from "node:fs";
import { inboxPathForSession } from "./inbox.ts";
import { ensurePrivateFolder, PRIVATE_FOLDER_MODE, temporaryFolderPath } from "./private-files.ts";

const TEMPORARY_INBOX_PREFIX = "pi-subagents-inbox-";

interface ParentInboxSlot {
	temporaryInbox: string | undefined;
	temporaryInboxCreated: boolean;
	receiverWanted: boolean;
	startReceiver: (() => void) | undefined;
}

declare global {
	var piSubagentsParentInboxV1: ParentInboxSlot | undefined;
}

function parentInboxSlot() {
	return (globalThis.piSubagentsParentInboxV1 ??= {
		temporaryInbox: undefined,
		temporaryInboxCreated: false,
		receiverWanted: false,
		startReceiver: undefined,
	});
}

function temporaryInboxPath() {
	const slot = parentInboxSlot();
	slot.temporaryInbox ??= temporaryFolderPath(TEMPORARY_INBOX_PREFIX);

	return slot.temporaryInbox;
}

export function ownInboxPath(sessionFile: string | null | undefined, env: NodeJS.ProcessEnv = process.env) {
	const ownSession = childSessionFile(env) ?? sessionFile;

	return ownSession ? inboxPathForSession(ownSession) : temporaryInboxPath();
}

export function prepareParentInbox(inbox: string) {
	const slot = parentInboxSlot();

	if (inbox !== slot.temporaryInbox) {
		ensurePrivateFolder(inbox);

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

export function publishParentReceiver(start: () => void) {
	parentInboxSlot().startReceiver = start;
}

export function withdrawParentReceiver(start: () => void) {
	const slot = parentInboxSlot();

	if (slot.startReceiver === start) slot.startReceiver = undefined;
}

export function parentReceiverWanted() {
	return parentInboxSlot().receiverWanted;
}

export function startParentReceiver() {
	parentInboxSlot().startReceiver?.();
}

export function openParentInbox(sessionFile: string | null | undefined, env: NodeJS.ProcessEnv = process.env) {
	const inbox = ownInboxPath(sessionFile, env);
	parentInboxSlot().receiverWanted = true;
	startParentReceiver();

	return inbox;
}
