import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLetterId, type LetterSender } from "../session/inbox.ts";
import type { MessageRecipient } from "../runtime/message-sender.ts";
import {
	noteQueuedQuestion,
	noteQuestionTaken,
	openQuestion,
	recordOpenQuestion,
	withdrawOpenQuestion,
} from "../runtime/open-question.ts";
import {
	askParent,
	lateQuestionPath,
	type QuestionLog,
	type QuestionPath,
	questionLog,
} from "../runtime/question-sender.ts";
import type { QuestionOutcome } from "./question-outcome.ts";

/**
 * A child's `subagent_message` with `kind: "question"` to its own parent,
 * after the checks for every kind and the target check (ADR 0006,
 * "Questions", checks 3 and 4): one open question at a time, then the path
 * from the parent's state (`src/runtime/question-sender.ts`).
 *
 * The question is open from before its letter is written until a reply
 * answers it (`src/runtime/open-question.ts`): Pi runs the calls of one
 * response in parallel, and a reply can be shown before this call returns.
 *
 * - Live: the question stays open and the child keeps working; the answer
 *   arrives as a steer.
 * - Ask and end: the run ends at once as "needs input"
 *   (`question-outcome.ts`); the result sets `terminate: true`.
 *
 * Typebox-free: it runs in the child extension graph.
 */

export interface ParentQuestion {
	recipient: MessageRecipient;
	sender: LetterSender;
	body: string;
	replyTo: string | undefined;
	/** Write the question's entry in the tree's metadata log (ADR 0006, "Metadata log"). */
	log(entry: QuestionLog): void;
}

/** What a question's tool result records; the TUI draws its status line from it (`subagent-message-render.ts`). */
export interface QuestionResultDetails {
	verdict: string;
	messageId?: string;
	to: string;
	kind: "question";
	/** The receiver's state that an accepted receipt names. */
	state?: string;
}

export type AskParent = (
	question: ParentQuestion,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
) => Promise<AgentToolResult<QuestionResultDetails>>;

function textResult(text: string, details: QuestionResultDetails): AgentToolResult<QuestionResultDetails> {
	return { content: [{ type: "text", text }], details };
}

/** The receiver's state in an accepted receipt that names an open tool call (`busyState` in `src/runtime/receipt-state.ts`). */
const RUNNING_TOOL_STATE = /^running /;

/**
 * Pi delivers the shown question only after the parent's whole tool batch
 * returns (ADR 0007): a lower bound on the wait, said once, so the child keeps
 * working and does not read the receipt as a reading.
 */
function busyNote(receipt: { state?: string }): string {
	return receipt.state !== undefined && RUNNING_TOOL_STATE.test(receipt.state)
		? "Your parent accepted it while running a tool and reads it only when that tool batch finishes. "
		: "";
}

/**
 * `parentGone`: positive evidence that the parent session has no running process (`src/runtime/parent-presence.ts`).
 * `waitHint`: how this child waits for the answer of a live question (ticket 14), for its tool result.
 * `watchLateReceipt`: read the late receipt of a question that went out queued (`late-receipt-watch.ts`).
 */
export function createAskParent(
	outcome: QuestionOutcome,
	parentGone: () => boolean,
	waitHint: string,
	watchLateReceipt: (ctx: ExtensionContext) => void,
): AskParent {
	return async (question, signal, ctx) => {
		const open = openQuestion();

		if (open) {
			// Refused by the sender's own check, before a letter exists.
			question.log({ verdict: "refused", id: undefined });

			throw new Error(
				`Refused: your question ${open.id} to your parent is still open, and you can have one open question at a time. Wait for its answer, or put this question in your final report.`,
			);
		}

		// Reserved before anything is awaited; never recorded again, so a reply shown during the wait stays an answer.
		const id = createLetterId();
		recordOpenQuestion({ id, body: question.body, askedAt: Date.now() });
		let path: QuestionPath;

		try {
			path = await askParent(
				question.recipient,
				question.sender,
				{ id, body: question.body, replyTo: question.replyTo },
				parentGone,
				{ signal },
			);
		} catch (error) {
			// `askParent` throws only when nothing was sent.
			withdrawOpenQuestion(id);
			throw error;
		}

		question.log(questionLog(path));

		// The letter is out and the parent may hold it: the question stays open; the call still fails with the error.
		if (path.path === "unresolved") throw path.error;

		const to = question.recipient.label;

		if (path.path === "refused") {
			withdrawOpenQuestion(id);

			return textResult(path.text, { verdict: "refused", to, kind: "question" });
		}

		if (path.path === "live") {
			const { receipt } = path;

			// No receipt within the wait: the late one decides the question when it comes (`createLateReceiptCheck`).
			if (receipt.verdict === "queued") {
				// A stopped call can return queued (`afterStop`): its late receipt must not end the run either.
				noteQueuedQuestion(id, question.recipient, signal?.aborted === true);
				watchLateReceipt(ctx);
			}

			const details: QuestionResultDetails = {
				verdict: receipt.verdict,
				messageId: receipt.messageId,
				to,
				kind: "question",
			};

			// The screen shows the receiver's state (`subagent-message-render.ts`); a queued receipt has none.
			if (receipt.state !== undefined) details.state = receipt.state;

			return textResult(
				`${receipt.text} ${busyNote(receipt)}Your question is open: keep working on what does not need the answer; it arrives as a message with reply_to ${receipt.messageId}. ${waitHint}`,
				details,
			);
		}

		const text = outcome.askAndEnd(question.body, path.reason, ctx);

		return {
			...textResult(text, { verdict: "needs-input", messageId: path.messageId, to, kind: "question" }),
			// Ends the loop when every tool in the batch agrees; the forced exit covers the rest.
			terminate: true,
		};
	};
}

/** One read of the late receipt of the open question, when it went out queued. */
export type LateReceiptCheck = (ctx: ExtensionContext) => Promise<void>;

/**
 * The check `late-receipt-watch.ts` makes for a question that went out queued
 * (a parent busy past the send's receipt wait, for example while it compacts):
 * the late receipt decides the question as it would have at the send.
 * "accepted" leaves it open, and the reads stop; a plain drop withdraws it,
 * with the receipt's text as the reason, which a running wait names; a decline
 * ends the run as "needs input" (`askAndEnd`, which also ends a running wait
 * or answer hold), except after a stopped call, where it only withdraws the
 * question, as a late decline after a stop does at the send (`afterStop` in
 * `question-sender.ts`). Under the delivery window a question often goes out
 * queued, so this is a common path. The metadata log keeps the entry the send
 * wrote ("queued").
 */
export function createLateReceiptCheck(outcome: QuestionOutcome): LateReceiptCheck {
	return async (ctx) => {
		const open = openQuestion();

		if (!open?.queuedAt) return;
		const path = await lateQuestionPath(open.queuedAt, open.id);

		if (!path || path.path === "unresolved") return;

		if (path.path === "live") noteQuestionTaken(open.id);
		else if (path.path === "refused") withdrawOpenQuestion(open.id, path.text);
		else if (open.stopped) {
			withdrawOpenQuestion(
				open.id,
				`Not sent: the call was stopped, and your parent declined the question (${path.reason}).`,
			);
		} else outcome.askAndEnd(open.body, path.reason, ctx);
	};
}
