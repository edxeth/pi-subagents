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

export interface ParentQuestion {
	recipient: MessageRecipient;
	sender: LetterSender;
	body: string;
	replyTo: string | undefined;
	log(entry: QuestionLog): void;
}

export interface QuestionResultDetails {
	verdict: string;
	messageId?: string;
	to: string;
	kind: "question";
	state?: string;
}

export type AskParent = (
	question: ParentQuestion,
	signal: AbortSignal | undefined,
	ctx: ExtensionContext,
) => Promise<AgentToolResult<QuestionResultDetails>>;

function textResult(text: string, details: QuestionResultDetails) {
	return { content: [{ type: "text", text }], details } satisfies AgentToolResult<QuestionResultDetails>;
}

const RUNNING_TOOL_STATE = /^running /;

function busyNote(receipt: { state?: string }) {
	return receipt.state !== undefined && RUNNING_TOOL_STATE.test(receipt.state)
		? "Your parent accepted it while running a tool and reads it only when that tool batch finishes. "
		: "";
}

export function createAskParent(
	outcome: QuestionOutcome,
	parentGone: () => boolean,
	waitHint: string,
	watchLateReceipt: (ctx: ExtensionContext) => void,
) {
	return (async (question, signal, ctx) => {
		const open = openQuestion();

		if (open) {
			question.log({ verdict: "refused", id: undefined });

			throw new Error(
				`Refused: your question ${open.id} to your parent is still open, and you can have one open question at a time. Wait for its answer, or put this question in your final report.`,
			);
		}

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
			withdrawOpenQuestion(id);
			throw error;
		}

		question.log(questionLog(path));

		if (path.path === "unresolved") throw path.error;

		const to = question.recipient.label;

		if (path.path === "refused") {
			withdrawOpenQuestion(id);

			return textResult(path.text, { verdict: "refused", to, kind: "question" });
		}

		if (path.path === "live") {
			const { receipt } = path;

			if (receipt.verdict === "queued") {
				noteQueuedQuestion(id, question.recipient, signal?.aborted === true);
				watchLateReceipt(ctx);
			}

			const details: QuestionResultDetails = {
				verdict: receipt.verdict,
				messageId: receipt.messageId,
				to,
				kind: "question",
			};

			if (receipt.state !== undefined) details.state = receipt.state;

			return textResult(
				`${receipt.text} ${busyNote(receipt)}Your question is open: keep working on what does not need the answer; it arrives as a message with reply_to ${receipt.messageId}. ${waitHint}`,
				details,
			);
		}

		const text = outcome.askAndEnd({ id, body: question.body }, path.reason, ctx);

		return {
			...textResult(text, { verdict: "needs-input", messageId: path.messageId, to, kind: "question" }),
			terminate: true,
		};
	}) satisfies AskParent;
}

export type LateReceiptCheck = (ctx: ExtensionContext) => Promise<void>;

export function createLateReceiptCheck(outcome: QuestionOutcome, show: (text: string) => void) {
	return (async (ctx) => {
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
		} else show(outcome.askAndEnd(open, path.reason, ctx));
	}) satisfies LateReceiptCheck;
}
