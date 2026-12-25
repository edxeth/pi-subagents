import type { SessionManager } from "@earendil-works/pi-coding-agent";
import type { FamilyMember } from "./tree/tree-members.ts";

export interface FamilyChild {
	id: string;
	name: string;
	agent: string | undefined;
	awaited: boolean;
	running: boolean;
}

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
