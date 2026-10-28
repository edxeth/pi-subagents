import { type ClaimedLetter, deleteClaimedLetter, writeReceipt } from "../session/inbox.ts";

/**
 * What a receiver does with a letter it drops at intake (ADR 0006,
 * "Receipts"): it deletes the letter and answers its sender with a "dropped"
 * receipt that names the reason (a rule, a size, a duplicate, an unknown
 * sender). Volume never drops a letter: the delivery window paces it instead
 * (`delivery-window.ts`).
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Drop a claimed letter at intake: delete it and answer its sender with a "dropped" receipt. */
export function dropLetter(inbox: string, claimed: ClaimedLetter, reason: string): void {
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict: "dropped", detail: reason });
}
