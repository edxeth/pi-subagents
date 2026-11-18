import { type ClaimedLetter, deleteClaimedLetter, writeReceipt } from "../session/inbox.ts";

export function dropLetter(inbox: string, claimed: ClaimedLetter, reason: string) {
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: reason });
}
