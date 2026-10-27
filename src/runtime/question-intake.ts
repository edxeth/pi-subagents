import {
	type ClaimedLetter,
	deleteClaimedLetter,
	isClaimAccepted,
	type Letter,
	markClaimAccepted,
	writeReceipt,
} from "../session/inbox.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * The receiver's half of a child's question (ADR 0006, "Questions", check 4):
 * whether this session can answer it while the child runs. It cannot when it
 * waits for that child's result (a sync launch or `subagent_wait`: its model
 * reads nothing until the child ends), or when it runs in print mode and its
 * turn does not stay open for that child: print mode never takes a turn from
 * idle, and only the durable turn (`durable-turn.ts`, ticket 15) keeps the
 * run open, for the children this process runs. Then the receiver declines
 * the question unshown, and the child ends its run with it as "needs input".
 * Only this receiver knows these states; the child itself checks the third
 * case of the ADR, a parent with no running process (`question-sender.ts`).
 *
 * Checked after the receiver's `message-from` rule and the size checks,
 * before the budgets, so a declined question spends none. A receiver that
 * takes over claimed letters after a crash (ADR 0006, "Recover") decides a
 * question again only when intake never accepted it: an accepted question is
 * marked on its claim before it is shown, and is shown again as a letter.
 *
 * Typebox-free: it runs in the child extension graph.
 */

/**
 * What intake knows of a letter's sender: its relation to this session,
 * whether this session waits for its result, and whether it is a child this
 * process runs now.
 */
interface QuestionSender {
	relation: EnvelopeRelation;
	awaited: boolean;
	running: boolean;
}

/**
 * How the receiving session takes turns: an interactive one wakes for a
 * question; a print-mode one with the durable turn keeps its run open while
 * the children it runs report; a print-mode one without it reads nothing
 * after its run.
 */
export type ReceiverTurns = "interactive" | "durable-turn" | "one-shot";

const PRINT_MODE_DECLINE = "your parent runs in print mode and reads nothing until you finish";

/** Why the receiver declines this letter, or undefined when it is not a question it must decline. */
function questionDecline(letter: Letter, sender: QuestionSender, turns: ReceiverTurns): string | undefined {
	if (letter.kind !== "question" || sender.relation !== "child") return undefined;

	if (sender.awaited) return "your parent waits for your result and reads nothing until you finish";

	if (turns === "one-shot") return PRINT_MODE_DECLINE;

	return turns === "durable-turn" && !sender.running ? PRINT_MODE_DECLINE : undefined;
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
	sender: QuestionSender,
	turns: ReceiverTurns,
): boolean {
	const reason = questionDecline(letter, sender, turns);

	if (!reason) return false;
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict: "declined", detail: reason });

	return true;
}

/** Intake accepted this letter: mark a question's claim so recovery shows it again instead of deciding it again. */
export function noteAcceptedQuestion(claimed: ClaimedLetter, letter: Letter): void {
	if (letter.kind === "question") markClaimAccepted(claimed);
}

/**
 * At recovery: a claimed question that intake never accepted is declined as
 * `declineQuestion` does at intake (`{ declined: true }`), or, when this
 * session can answer it live, marked accepted before it is shown, so a later
 * recovery shows it again instead of deciding it again. Every other rebuilt
 * letter, an accepted question included, passes through unchanged.
 */
export function recoveredLetter<Rebuilt extends { letter: Letter; sender: QuestionSender }>(
	rebuilt: Rebuilt | { refusal: string },
	inbox: string,
	claimed: ClaimedLetter,
	turns: ReceiverTurns,
): Rebuilt | { refusal: string } | { declined: true } {
	if ("refusal" in rebuilt || isClaimAccepted(claimed)) return rebuilt;

	if (declineQuestion(inbox, claimed, rebuilt.letter, rebuilt.sender, turns)) return { declined: true };
	noteAcceptedQuestion(claimed, rebuilt.letter);

	return rebuilt;
}
