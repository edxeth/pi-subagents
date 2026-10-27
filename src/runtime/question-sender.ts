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
 * check 4): the path comes from the parent's state.
 *
 * - No running process: the child knows this itself, on positive evidence
 *   (`parentGone`, from `parent-process.ts`). The question takes the
 *   ask-and-end path at once and no letter is written, so the parent sees it
 *   only in the "needs input" outcome.
 * - Otherwise the question is written as a letter, and only the parent's
 *   receiver knows the rest: it accepts the question when it can answer live,
 *   or declines it unshown when it waits for this child's result or runs in
 *   print mode (`question-intake.ts`), which is the ask-and-end path.
 * - No receipt within the wait: the parent runs but is busy without a run (a
 *   compaction) or slow. That is the live path: the letter waits in the
 *   inbox, the question is open, and the child keeps working. A live parent
 *   that is busy never ends its child's run.
 *
 * Typebox-free: it runs in the child extension graph.
 */

export type QuestionPath =
	/** The parent holds the question, or will once it claims the letter, and can answer while the child runs. */
	| { path: "live"; receipt: SendReceipt }
	/** The parent cannot answer live; `reason` says why. The parent never shows a letter for it. */
	| { path: "ask-and-end"; messageId: string; reason: string }
	/** Nothing is open and nothing is recorded: the parent dropped the question, or the call was stopped first. */
	| { path: "refused"; text: string };

/** The reason a parent whose process has exited cannot answer live. */
const NO_PARENT_PROCESS = "your parent has no running process";

/** The path a receipt decides; undefined for "queued" (no receipt yet). */
function fromReceipt(receipt: SendReceipt): QuestionPath | undefined {
	if (receipt.verdict === "accepted") return { path: "live", receipt };

	if (receipt.verdict === "declined") {
		return { path: "ask-and-end", messageId: receipt.messageId, reason: receipt.text };
	}

	if (receipt.verdict === "dropped") return { path: "refused", text: receipt.text };

	return undefined;
}

/**
 * The call was stopped while no receipt had come. The child takes the letter
 * back when no receiver claimed it yet; when the parent's receiver claimed it
 * first, its receipt follows the claim, and the question is the parent's: a
 * late "accepted" (or no receipt yet) leaves it open. A late "declined" after
 * a stop records nothing: the operator stopped the call, so the run does not
 * end on its own.
 */
async function afterStop(recipient: MessageRecipient, receipt: SendReceipt): Promise<QuestionPath> {
	if (withdrawLetter(recipient.inbox, receipt.messageId)) {
		return {
			path: "refused",
			text: "Not sent: the call was stopped before your parent took the question, and it was taken back.",
		};
	}

	const late = await awaitReceipt(recipient, receipt.messageId);

	if (late.verdict === "declined") {
		return {
			path: "refused",
			text: `Not sent: the call was stopped, and your parent declined the question (${late.text}).`,
		};
	}

	return fromReceipt(late) ?? { path: "live", receipt: late };
}

/** Send `body` as a question to the parent at `recipient` under the reserved letter id `id`, and find its path. */
export async function askParent(
	recipient: MessageRecipient,
	sender: LetterSender,
	question: { id: string; body: string; replyTo: string | undefined },
	parentGone: () => boolean,
	wait: ReceiptWait = {},
): Promise<QuestionPath> {
	if (parentGone()) return { path: "ask-and-end", messageId: question.id, reason: NO_PARENT_PROCESS };
	const receipt = await sendLetter(recipient, sender, { kind: "question", ...question }, wait);
	const decided = fromReceipt(receipt);

	if (decided) return decided;

	if (wait.signal?.aborted) return afterStop(recipient, receipt);

	// The parent exited during the wait: take the question back so it travels in the outcome, unless it was claimed.
	if (parentGone() && withdrawLetter(recipient.inbox, receipt.messageId)) {
		return { path: "ask-and-end", messageId: receipt.messageId, reason: NO_PARENT_PROCESS };
	}

	return { path: "live", receipt };
}
