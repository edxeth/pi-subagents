import { appendMessageLog, readLastNamed, writeLastNamed } from "../session/tree-directory.ts";
import type { AddressedMember, MessageAddress } from "./message-family.ts";
import { SIDEWAYS_LETTERS_PER_TASK } from "./message-limits.ts";
import { recordTaskMessageSpend, taskMessageSpend } from "./observation-ledger.ts";

/**
 * What a sender's runtime keeps about the messages it sends (ADR 0006,
 * "Budgets" and "Transport"; ticket 12):
 *
 * - The sideways and long-hop budget: 2 letters per sender per task to
 *   members that are neither its parent nor its children. The sender charges
 *   a letter just before it writes it, so two calls in one batch cannot both
 *   take the last one; the charge lives in the sender's task record
 *   (`observation-ledger.ts`), so a reload or a resume without a task keeps it.
 * - The metadata log of the tree directory: sender, receiver, id, kind,
 *   bytes, verdict and time of every message whose receiver resolved, refused
 *   ones included. Never the body.
 * - The member each name this sender messaged last resolved to, so a name
 *   that now names another member is refused (`tree-addressing.ts`).
 *
 * A sender without a tree directory still counts the budget; it logs and
 * remembers nothing.
 *
 * Typebox-free: the child extension graph sends too.
 */

const SIDEWAYS_REFUSAL = `Refused: the sideways and long-hop budget (${SIDEWAYS_LETTERS_PER_TASK} messages per task to members that are not your parent or your children) is spent; it resets when you get a new task.`;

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
	/** Charge a sideways or long-hop letter about to be written, or return the refusal that names the budget. */
	reserve(address: Exclude<MessageAddress, { refusal: string }>): string | undefined;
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
		reserve(address) {
			if (address.relation !== "other") return undefined;
			const spend = taskMessageSpend();

			if (spend.sideways >= SIDEWAYS_LETTERS_PER_TASK) return SIDEWAYS_REFUSAL;
			recordTaskMessageSpend({ ...spend, sideways: spend.sideways + 1 });

			return undefined;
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
