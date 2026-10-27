import type { AgentToolResult, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLetterId, type LetterSender } from "../session/inbox.ts";
import type { MessageRecipient } from "../runtime/message-sender.ts";
import { openQuestion, recordOpenQuestion, withdrawOpenQuestion } from "../runtime/open-question.ts";
import { askParent, type QuestionLog, type QuestionPath, questionLog } from "../runtime/question-sender.ts";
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

export type AskParent = (
	question: ParentQuestion,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
) => Promise<AgentToolResult<Record<string, string>>>;

function textResult(text: string, details: Record<string, string>): AgentToolResult<Record<string, string>> {
	return { content: [{ type: "text", text }], details };
}

/**
 * `parentGone`: positive evidence that the parent session has no running process (`src/runtime/parent-presence.ts`).
 * `waitHint`: how this child waits for the answer of a live question (ticket 14), for its tool result.
 */
export function createAskParent(outcome: QuestionOutcome, parentGone: () => boolean, waitHint: string): AskParent {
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

			return textResult(
				`${receipt.text} Your question is open: keep working on what does not need the answer; it arrives as a message with reply_to ${receipt.messageId}. ${waitHint}`,
				{ verdict: receipt.verdict, messageId: receipt.messageId, to, kind: "question" },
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
