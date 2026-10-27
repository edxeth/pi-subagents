import { type ClaimedLetter, deleteClaimedLetter, type Letter, writeReceipt } from "../session/inbox.ts";
import type { MemberRelation } from "./message-rules.ts";

/**
 * The receiver's half of a child's question (ADR 0006, "Questions", check 4):
 * whether this session can answer it while the child runs. It cannot when it
 * waits for that child's result (a sync launch or `subagent_wait`: its model
 * reads nothing until the child ends) or when it runs in print mode, which
 * never takes a turn from idle. Then the receiver declines the question
 * unshown, and the child ends its run with it as "needs input". Only this
 * receiver knows these two states; the child itself checks the third case of
 * the ADR, a parent with no running process (`question-sender.ts`).
 *
 * Checked after the receiver's `message-from` rule and the size checks,
 * before the budgets, so a declined question spends none.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/** Why the receiver declines this letter, or undefined when it is not a question it must decline. */
function questionDecline(
	letter: Letter,
	relation: MemberRelation,
	awaited: boolean,
	oneShot: boolean,
): string | undefined {
	if (letter.kind !== "question" || relation !== "child") return undefined;

	if (awaited) return "your parent waits for your result and reads nothing until you finish";

	return oneShot ? "your parent runs in print mode and reads nothing until you finish" : undefined;
}

/**
 * Decline a claimed question this session cannot answer live: delete it and
 * answer its sender with a "declined" receipt that names the reason. True when
 * it declined the letter; false leaves the letter to the usual intake.
 */
export function declineQuestion(
	inbox: string,
	claimed: ClaimedLetter,
	letter: Letter,
	sender: { relation: MemberRelation; awaited: boolean },
	oneShot: boolean,
): boolean {
	const reason = questionDecline(letter, sender.relation, sender.awaited, oneShot);

	if (!reason) return false;
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict: "declined", detail: reason });

	return true;
}
