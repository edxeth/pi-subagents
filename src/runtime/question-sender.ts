import { type LetterSender, withdrawLetter } from "../session/inbox.ts";
import {
	awaitReceipt,
	type MessageRecipient,
	publishLetter,
	type ReceiptWait,
	type SendReceipt,
} from "./message-sender.ts";

/**
 * How a child's question to its own parent travels (ADR 0006, "Questions",
 * check 4): the path comes from the parent's state.
 *
 * - No running process: the child knows this itself, on positive evidence
 *   (`parentGone`, from `parent-presence.ts`). The question takes the
 *   ask-and-end path at once and no letter is written, so the parent sees it
 *   only in the "needs input" outcome.
 * - Otherwise the question is written as a letter, and only the parent's
 *   receiver knows the rest: it accepts the question when it can answer live,
 *   or declines it unshown when it waits for this child's result or runs in
 *   print mode (`question-intake.ts`), which is the ask-and-end path.
 * - The parent's receiver drops the question (a rule, a size, a duplicate):
 *   nothing stays open, and the child can correct and ask again. Volume never
 *   drops a question; the delivery window paces it (`delivery-window.ts`).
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
	/**
	 * The parent cannot answer live; `reason` says why. The parent never shows a
	 * letter for it. `letter` is false when no letter stays in its inbox (the
	 * parent has no running process).
	 */
	| { path: "ask-and-end"; letter: boolean; messageId: string; reason: string }
	/**
	 * Nothing is open and nothing is recorded: the parent dropped the question
	 * (`dropped`), or the call was stopped first and the letter taken back
	 * (`refused`, no letter) or declined late (`declined`).
	 */
	| { path: "refused"; verdict: "dropped" | "refused" | "declined"; id: string | undefined; text: string }
	/**
	 * The letter is out and a receiver took it, but its receipt could not be
	 * read: the parent may hold the question, so it stays open. `error` is the
	 * failure of the receipt wait.
	 */
	| { path: "unresolved"; messageId: string; error: unknown };

/** A question's entry in the metadata log of the tree (`MessageLogEntry` in `src/session/tree-directory.ts`). */
export interface QuestionLog {
	verdict: "accepted" | "queued" | "dropped" | "declined" | "refused";
	/** The letter id; undefined when no letter stays written. */
	id: string | undefined;
	detail?: string;
}

/** The reason a parent whose process has exited cannot answer live. */
const NO_PARENT_PROCESS = "your parent has no running process";

/** The log's detail for a question declined without a letter: the verdict a receiver gives when it cannot answer live. */
const NO_RUNNING_PARENT_DETAIL = "no running parent process";

/**
 * What the metadata log records for a question (ADR 0006, "Metadata log":
 * every message): the verdict the receipt gave when a letter was written, and
 * `declined` with a detail when the parent has no running process and no
 * letter was written.
 */
export function questionLog(path: QuestionPath): QuestionLog {
	if (path.path === "live") return { verdict: path.receipt.verdict, id: path.receipt.messageId };

	if (path.path === "ask-and-end") {
		return path.letter
			? { verdict: "declined", id: path.messageId }
			: { verdict: "declined", id: undefined, detail: NO_RUNNING_PARENT_DETAIL };
	}

	if (path.path === "refused") return { verdict: path.verdict, id: path.id };

	// The letter is out, and no receipt could be read: as a send with no receipt yet.
	return { verdict: "queued", id: path.messageId };
}

/** The path a receipt decides; undefined for "queued" (no receipt yet). */
function fromReceipt(receipt: SendReceipt): QuestionPath | undefined {
	if (receipt.verdict === "accepted") return { path: "live", receipt };

	if (receipt.verdict === "declined") {
		return {
			path: "ask-and-end",
			letter: true,
			messageId: receipt.messageId,
			reason: receipt.text,
		};
	}

	if (receipt.verdict === "dropped") {
		return { path: "refused", verdict: "dropped", id: receipt.messageId, text: receipt.text };
	}

	return undefined;
}

/**
 * The call was stopped. With no receipt yet, the child takes the letter back
 * when no receiver claimed it; when the parent's receiver claimed it first,
 * its receipt follows the claim. A receipt that came with the stop, in the
 * same poll, counts as one that came after it. The question is the parent's:
 * a late "accepted" (or no receipt yet) leaves it open. A late "declined"
 * records only the verdict: the operator stopped the call, so the run does
 * not end on its own.
 */
async function afterStop(recipient: MessageRecipient, receipt: SendReceipt): Promise<QuestionPath> {
	if (receipt.verdict === "queued" && withdrawLetter(recipient.inbox, receipt.messageId)) {
		return {
			path: "refused",
			verdict: "refused",
			id: undefined,
			text: "Not sent: the call was stopped before your parent took the question, and it was taken back.",
		};
	}

	const late = receipt.verdict === "queued" ? await awaitReceipt(recipient, receipt.messageId) : receipt;

	if (late.verdict === "declined") {
		return {
			path: "refused",
			verdict: "declined",
			id: late.messageId,
			text: `Not sent: the call was stopped, and your parent declined the question (${late.text}).`,
		};
	}

	return fromReceipt(late) ?? { path: "live", receipt: late };
}

/**
 * Send `body` as a question to the parent at `recipient` under the reserved
 * letter id `id`, and find its path. It throws only when nothing was sent:
 * the letter could not be written, or it was taken back after a failed
 * receipt read.
 */
export async function askParent(
	recipient: MessageRecipient,
	sender: LetterSender,
	question: { id: string; body: string; replyTo: string | undefined },
	parentGone: () => boolean,
	wait: ReceiptWait = {},
): Promise<QuestionPath> {
	if (parentGone()) {
		return {
			path: "ask-and-end",
			letter: false,
			messageId: question.id,
			reason: NO_PARENT_PROCESS,
		};
	}

	// A failure here throws before anything is sent.
	publishLetter(recipient, sender, { kind: "question", body: question.body, replyTo: question.replyTo }, question.id);

	try {
		// Every receipt wait after publication, the late one after a stop included, is inside this handler.
		return await pathOfPublished(recipient, question.id, parentGone, wait);
	} catch (error) {
		// A failed receipt read is no proof that nothing was sent. `error` is thrown only when the letter is known
		// to be taken back; a letter a receiver took, or one that could not be taken back, leaves the question open.
		let withdrawn = false;

		try {
			withdrawn = withdrawLetter(recipient.inbox, question.id);
		} catch (withdrawError) {
			// The original error surfaces; the failed withdrawal travels with it.
			if (error instanceof Error) error.cause ??= withdrawError;
		}

		if (withdrawn) throw error;

		return { path: "unresolved", messageId: question.id, error };
	}
}

/**
 * The path a late receipt decides for question `id`, which went out queued (no
 * receipt within the wait): undefined while none has come. "live" means the
 * parent took it and holds it.
 */
export async function lateQuestionPath(recipient: MessageRecipient, id: string): Promise<QuestionPath | undefined> {
	const receipt = await awaitReceipt(recipient, id, { timeoutMs: 0 });

	if (receipt.verdict === "queued") return undefined;

	return fromReceipt(receipt) ?? { path: "live", receipt };
}

/** The path of a question whose letter `id` is out: its receipts decide it. */
async function pathOfPublished(
	recipient: MessageRecipient,
	id: string,
	parentGone: () => boolean,
	wait: ReceiptWait,
): Promise<QuestionPath> {
	const receipt = await awaitReceipt(recipient, id, wait);

	// The stop is checked first: a receipt read in the poll the stop ended must not end the run.
	if (wait.signal?.aborted) return afterStop(recipient, receipt);
	const decided = fromReceipt(receipt);

	if (decided) return decided;

	// The parent exited during the wait: take the question back so it travels in the outcome, unless it was claimed.
	if (parentGone() && withdrawLetter(recipient.inbox, receipt.messageId)) {
		return {
			path: "ask-and-end",
			letter: false,
			messageId: receipt.messageId,
			reason: NO_PARENT_PROCESS,
		};
	}

	return { path: "live", receipt };
}
