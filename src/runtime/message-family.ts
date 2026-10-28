import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { MessageRecipient } from "./message-sender.ts";
import type { MemberRelation, ReceiverRuleFacts } from "./message-rules.ts";
import type { FamilyMember } from "./tree-members.ts";

/**
 * What a session's runtime knows about its own children, shared between the
 * two extension graphs of one process (ADR 0006, "Trust boundary": a receiver
 * derives the relation from its own facts, never from a letter field).
 *
 * The main extension (`src/tools/parent-messaging.ts`) launches the children
 * and publishes this from its running registry; the receiver and the
 * `subagent_message` tool of a subagent live in the child extension graph
 * (`src/tools/subagent-done.ts`), which cannot import that registry. A
 * process without the main extension has no children, and nothing is
 * published.
 *
 * Typebox-free: the child extension graph imports it.
 */

/** A direct child of this session, found by the inbox a letter names as its sender's. */
export interface FamilyChild {
	id: string;
	name: string;
	/** The agent file the child was launched from; undefined for a launch without one. Its parent's `message-from` matches this. */
	agent: string | undefined;
	/** True while this session waits for the child's result (a sync launch or resume, or a mixed batch). */
	awaited: boolean;
	/** True while the child runs in this process, so its report comes to this session (`durable-turn.ts`). */
	running: boolean;
}

/**
 * The receiver as the tree directory knows it; `byName` is the name or path
 * the model addressed it by, `path` its tree path when the directory has the
 * chain up to the top-level session.
 */
export interface AddressedMember {
	id: string;
	name: string;
	byName: string | undefined;
	path: string | undefined;
}

/**
 * Where a model's `to` points: the recipient, its relation to the sender, the
 * facts the rules of both sides need and the member it is, or the refusal the
 * model reads. A relation of "other" is a sideways or long-hop message.
 */
export type MessageAddress =
	| {
			recipient: MessageRecipient;
			relation: MemberRelation;
			rules: ReceiverRuleFacts;
			member: AddressedMember;
			refusal?: undefined;
	  }
	| { refusal: string; recipient?: undefined; relation?: undefined; rules?: undefined; member?: undefined };

export interface MessageFamily {
	/**
	 * The child that sends from this inbox: one this process runs or ran, or one
	 * the receiver's own session records launching (`session`, whose inbox is
	 * `ownInbox`), which a resumed session has no running record of.
	 */
	childByInbox(inbox: string, session: Pick<SessionManager, "getEntries">, ownInbox: string): FamilyChild | undefined;
	/** The children this process launched: running, and ended with a result. */
	children(): FamilyMember[];
}

declare global {
	/** Versioned like `piSubagentsMessageReceiverV1`; each load of the main extension replaces it. */
	var piSubagentsMessageFamilyV1: MessageFamily | undefined;
}

export function publishMessageFamily(family: MessageFamily): void {
	globalThis.piSubagentsMessageFamilyV1 = family;
}

/** This process's children, or undefined when the main extension is not loaded here. */
export function messageFamily(): MessageFamily | undefined {
	return globalThis.piSubagentsMessageFamilyV1;
}
