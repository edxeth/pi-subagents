import {
	type ClaimedLetter,
	deleteClaimedLetter,
	isClaimAccepted,
	type Letter,
	markClaimAccepted,
	writeReceipt,
} from "../session/inbox.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

interface QuestionSender {
	relation: EnvelopeRelation;
	awaited: boolean;
	running: boolean;
}

export type ReceiverTurns = "interactive" | "durable-turn" | "one-shot";

const PRINT_MODE_DECLINE = "your parent runs in print mode and reads nothing until you finish";

function questionDecline(letter: Letter, sender: QuestionSender, turns: ReceiverTurns) {
	if (letter.kind !== "question" || sender.relation !== "child") return undefined;

	if (sender.awaited) return "your parent waits for your result and reads nothing until you finish";

	if (turns === "one-shot") return PRINT_MODE_DECLINE;

	return turns === "durable-turn" && !sender.running ? PRINT_MODE_DECLINE : undefined;
}

export function declineQuestion(
	inbox: string,
	claimed: ClaimedLetter,
	letter: Letter,
	sender: QuestionSender,
	turns: ReceiverTurns,
) {
	const reason = questionDecline(letter, sender, turns);

	if (!reason) return false;
	deleteClaimedLetter(claimed.path);
	writeReceipt(inbox, { id: claimed.id, verdict: "declined", detail: reason });

	return true;
}

export function noteAcceptedQuestion(claimed: ClaimedLetter, letter: Letter) {
	if (letter.kind === "question") markClaimAccepted(claimed);
}

export function recoveredLetter<Rebuilt extends { letter: Letter; sender: QuestionSender }>(
	rebuilt: Rebuilt | { refusal: string },
	inbox: string,
	claimed: ClaimedLetter,
	turns: ReceiverTurns,
) {
	if ("refusal" in rebuilt || isClaimAccepted(claimed)) return rebuilt;

	if (declineQuestion(inbox, claimed, rebuilt.letter, rebuilt.sender, turns)) return { declined: true } as const;
	noteAcceptedQuestion(claimed, rebuilt.letter);

	return rebuilt;
}
