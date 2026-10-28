import { appendMessageLog, readLastNamed, writeLastNamed } from "../session/tree-directory.ts";
import type { AddressedMember } from "./message-family.ts";

/**
 * What a sender's runtime keeps about the messages it sends (ADR 0006,
 * "Transport"; ticket 12):
 *
 * - The metadata log of the tree directory: sender, receiver, id, kind,
 *   bytes, verdict and time of every message whose receiver resolved, refused
 *   ones included. Never the body.
 * - The member each name this sender messaged last resolved to, so a name
 *   that now names another member is refused (`tree-addressing.ts`).
 *
 * A sender without a tree directory logs and remembers nothing.
 *
 * Typebox-free: the child extension graph sends too.
 */

export interface SentMessage {
	kind: string;
	body: string;
	/** The letter id, or undefined when the tool refused before writing. */
	id: string | undefined;
	verdict: "accepted" | "queued" | "dropped" | "declined" | "refused";
	/** Why, where the verdict alone does not say (`MessageLogEntry`). */
	detail?: string;
}

export interface SendLedger {
	/** The names this sender last messaged members under. */
	lastNamed(): ReadonlyMap<string, string>;
	/** Log one message and, for a written letter, remember the name it went under. */
	record(member: AddressedMember, message: SentMessage): void;
}

/** The ledger of the sender with this member id; `treeDirectory` gives its tree directory at the time of a send, if any. */
export function createSendLedger(treeDirectory: () => string | undefined, senderId: string): SendLedger {
	return {
		lastNamed() {
			const directory = treeDirectory();

			return directory ? readLastNamed(directory, senderId) : new Map();
		},
		record(member, message) {
			const directory = treeDirectory();

			if (!directory) return;
			appendMessageLog(directory, {
				time: Date.now(),
				sender: senderId,
				receiver: member.id,
				id: message.id,
				kind: message.kind,
				bytes: Buffer.byteLength(message.body, "utf8"),
				verdict: message.verdict,
				// JSON leaves out an undefined detail, so only an entry that has one carries the key.
				detail: message.detail,
			});

			if (message.id === undefined) return;
			// Sent by id, name or path, the member's own name and tree path now mean this member to this sender.
			const named = new Map(readLastNamed(directory, senderId));
			named.set(member.name, member.id);

			if (member.path !== undefined) named.set(member.path, member.id);

			if (member.byName !== undefined) named.set(member.byName, member.id);
			writeLastNamed(directory, senderId, named);
		},
	};
}
