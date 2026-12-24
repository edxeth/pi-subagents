import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { MessageRecipient } from "./message-sender.ts";
import type { MemberRelation, ReceiverRuleFacts } from "./message-rules.ts";
import type { FamilyMember } from "./tree/tree-members.ts";

export interface FamilyChild {
	id: string;
	name: string;
	agent: string | undefined;
	awaited: boolean;
	running: boolean;
}

export interface AddressedMember {
	id: string;
	name: string;
	agent: string | undefined;
	byName: string | undefined;
	path: string | undefined;
}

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
	childByInbox(inbox: string, session: Pick<SessionManager, "getEntries">, ownInbox: string): FamilyChild | undefined;
	children(): FamilyMember[];
}

declare global {
	var piSubagentsMessageFamilyV1: MessageFamily | undefined;
}

export function publishMessageFamily(family: MessageFamily) {
	globalThis.piSubagentsMessageFamilyV1 = family;
}

export function messageFamily() {
	return globalThis.piSubagentsMessageFamilyV1;
}

export function resetMessageFamilyForTest() {
	globalThis.piSubagentsMessageFamilyV1 = undefined;
}
