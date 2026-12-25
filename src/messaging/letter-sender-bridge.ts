import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { LetterOrigin, MessageKind, MoveTarget } from "./inbox.ts";
import type { SendReceipt } from "./message-sender.ts";

export interface CheckedLetter {
	to: string;
	body: string;
	kind: Exclude<MessageKind, "question">;
	origin?: LetterOrigin;
	target?: MoveTarget;
}

// WARNING: a refusal is a value and comes before the letter is written; a thrown error can come after it. It is a plain field, not an error class: the slot crosses module caches, where instanceof fails.
export type LetterSendResult = { receipt: SendReceipt; refusal?: undefined } | { refusal: string; receipt?: undefined };

export type LetterSend = (
	ctx: ExtensionContext,
	letter: CheckedLetter,
	signal: AbortSignal | undefined,
) => Promise<LetterSendResult>;

interface LetterSenderSlot {
	owner: symbol;
	send: LetterSend;
}

// WARNING: Pi loads each extension entry with its own module cache: a nested session registers subagent_message from src/child/subagent-done.ts, and the /jobs overlay of src/index.ts reaches it only through this slot.
declare global {
	var piSubagentsLetterSenderV2: LetterSenderSlot | undefined;
}

export function publishLetterSender(owner: symbol, send: LetterSend) {
	globalThis.piSubagentsLetterSenderV2 = { owner, send };
}

export function withdrawLetterSender(owner: symbol) {
	if (globalThis.piSubagentsLetterSenderV2?.owner === owner) globalThis.piSubagentsLetterSenderV2 = undefined;
}

export function letterSender() {
	return globalThis.piSubagentsLetterSenderV2?.send;
}
