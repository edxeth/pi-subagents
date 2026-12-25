import { appendMessageLog, readLastNamed, writeLastNamed } from "./tree/tree-directory.ts";
import type { AddressedMember } from "./message-family.ts";
import type { SendReceipt } from "./message-sender.ts";

export interface SentMessage {
	kind: string;
	body: string;
	id: string | undefined;
	verdict: SendReceipt["verdict"] | "refused";
	detail?: string;
}

export interface SendLedger {
	lastNamed(): ReadonlyMap<string, string>;
	record(member: AddressedMember, message: SentMessage): void;
}

export function createSendLedger(treeDirectory: () => string | undefined, senderId: string) {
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
				detail: message.detail,
			});

			if (message.id === undefined) return;
			const named = new Map(readLastNamed(directory, senderId));
			named.set(member.name, member.id);

			if (member.path !== undefined) named.set(member.path, member.id);

			if (member.byName !== undefined) named.set(member.byName, member.id);
			writeLastNamed(directory, senderId, named);
		},
	} satisfies SendLedger;
}
