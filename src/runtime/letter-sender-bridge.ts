import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LetterOrigin, MessageKind, MoveTarget } from "../session/inbox.ts";
import type { SendReceipt } from "./message-sender.ts";

export interface CheckedLetter {
	to: string;
	body: string;
	kind: Exclude<MessageKind, "question">;
	origin?: LetterOrigin;
	target?: MoveTarget;
}

export type LetterSend = (
	ctx: ExtensionContext,
	letter: CheckedLetter,
	signal: AbortSignal | undefined,
) => Promise<{ receipt: SendReceipt }>;

interface LetterSenderSlot {
	owner: symbol;
	send: LetterSend;
}

// WARNING: Pi loads each extension entry with its own module cache: a nested session registers subagent_message from src/tools/subagent-done.ts, and the /jobs overlay of src/index.ts reaches it only through this slot.
declare global {
	var piSubagentsLetterSenderV1: LetterSenderSlot | undefined;
}

export function publishLetterSender(owner: symbol, send: LetterSend) {
	globalThis.piSubagentsLetterSenderV1 = { owner, send };
}

export function withdrawLetterSender(owner: symbol) {
	if (globalThis.piSubagentsLetterSenderV1?.owner === owner) globalThis.piSubagentsLetterSenderV1 = undefined;
}

export function letterSender() {
	return globalThis.piSubagentsLetterSenderV1?.send;
}
