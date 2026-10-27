import { type LetterSender, withdrawLetter } from "../session/inbox.ts";
import {
	awaitReceipt,
	type MessageRecipient,
	type ReceiptWait,
	sendLetter,
	type SendReceipt,
} from "./message-sender.ts";

/**
 * How a child's question to its own parent travels (ADR 0006, "Questions",
 * check 4): the path comes from the parent's state, as the parent's own
 * receiver reports it.
 *
 * The question is written as a letter. The parent's receiver accepts it when
 * it can answer live (the live path), or declines it unshown when it waits for
 * this child's result or runs in print mode (`src/runtime/question-intake.ts`).
 * When no receiver claims it within the receipt wait, the parent has no
 * running process that reads its inbox: the child takes the letter back, so
 * the parent never sees the question twice, and the question takes the
 * ask-and-end path instead of being refused as an exited address. A parent
 * busy without a run (a compaction) for longer than the wait is taken for
 * one without a process; its question still reaches it, in the outcome.
 *
 * Typebox-free: it runs in the child extension graph.
 */

export type QuestionPath =
	/** The parent holds the question and can answer while the child runs. */
	| { path: "live"; receipt: SendReceipt }
	/** The parent cannot answer live; `reason` says why. The parent never shows the letter. */
	| { path: "ask-and-end"; messageId: string; reason: string }
	/** Nothing happened: the parent dropped the question, or the call was stopped before the parent took it. */
	| { path: "refused"; text: string };

/** The reason a parent that never claimed the question cannot answer it live. */
const NO_PARENT_PROCESS = "your parent has no running process that reads its messages";

function fromReceipt(receipt: SendReceipt): QuestionPath | undefined {
	if (receipt.verdict === "accepted") return { path: "live", receipt };

	if (receipt.verdict === "declined") {
		return { path: "ask-and-end", messageId: receipt.messageId, reason: receipt.text };
	}

	if (receipt.verdict === "dropped") return { path: "refused", text: receipt.text };

	return undefined;
}

/** Send `body` as a question to the parent at `recipient` and find its path. */
export async function askParent(
	recipient: MessageRecipient,
	sender: LetterSender,
	question: { body: string; replyTo: string | undefined },
	wait: ReceiptWait = {},
): Promise<QuestionPath> {
	const receipt = await sendLetter(recipient, sender, { kind: "question", ...question }, wait);
	const decided = fromReceipt(receipt);

	if (decided) return decided;

	if (withdrawLetter(recipient.inbox, receipt.messageId)) {
		if (wait.signal?.aborted) {
			return {
				path: "refused",
				text: "Not sent: the call was stopped before your parent took the question, and it was taken back.",
			};
		}

		return { path: "ask-and-end", messageId: receipt.messageId, reason: NO_PARENT_PROCESS };
	}

	// The parent's receiver claimed it while the wait ended: its receipt follows the claim.
	const late = await awaitReceipt(recipient, receipt.messageId, { ...wait, signal: undefined });

	// A parent that claimed the question holds it; with no receipt yet it is still the parent's to answer.
	return fromReceipt(late) ?? { path: "live", receipt: late };
}
