import { type LetterSender, withdrawLetter } from "../session/inbox.ts";
import {
	awaitReceipt,
	type MessageRecipient,
	publishLetter,
	type ReceiptWait,
	type SendReceipt,
} from "./message-sender.ts";

export type QuestionPath =
	| { path: "live"; receipt: SendReceipt }
	| { path: "ask-and-end"; letter: boolean; messageId: string; reason: string }
	| { path: "refused"; verdict: "dropped" | "refused" | "declined"; id: string | undefined; text: string }
	| { path: "unresolved"; messageId: string; error: unknown };

export interface QuestionLog {
	verdict: "accepted" | "queued" | "dropped" | "declined" | "refused";
	id: string | undefined;
	detail?: string;
}

function asQuestionPath(path: QuestionPath) {
	return path;
}

const NO_PARENT_PROCESS = "your parent has no running process";

const NO_RUNNING_PARENT_DETAIL = "no running parent process";

export function questionLog(path: QuestionPath) {
	if (path.path === "live") return { verdict: path.receipt.verdict, id: path.receipt.messageId } satisfies QuestionLog;

	if (path.path === "ask-and-end") {
		return path.letter
			? ({ verdict: "declined", id: path.messageId } satisfies QuestionLog)
			: ({ verdict: "declined", id: undefined, detail: NO_RUNNING_PARENT_DETAIL } satisfies QuestionLog);
	}

	if (path.path === "refused") return { verdict: path.verdict, id: path.id } satisfies QuestionLog;

	return { verdict: "queued", id: path.messageId } satisfies QuestionLog;
}

function fromReceipt(receipt: SendReceipt) {
	if (receipt.verdict === "accepted") return { path: "live", receipt } satisfies QuestionPath;

	if (receipt.verdict === "declined") {
		return {
			path: "ask-and-end",
			letter: true,
			messageId: receipt.messageId,
			reason: receipt.text,
		} satisfies QuestionPath;
	}

	if (receipt.verdict === "dropped") {
		return { path: "refused", verdict: "dropped", id: receipt.messageId, text: receipt.text } satisfies QuestionPath;
	}

	return undefined;
}

async function afterStop(recipient: MessageRecipient, receipt: SendReceipt) {
	if (receipt.verdict === "queued" && withdrawLetter(recipient.inbox, receipt.messageId)) {
		return {
			path: "refused",
			verdict: "refused",
			id: undefined,
			text: "Not sent: the call was stopped before your parent took the question, and it was taken back.",
		} satisfies QuestionPath;
	}

	const late = receipt.verdict === "queued" ? await awaitReceipt(recipient, receipt.messageId) : receipt;

	if (late.verdict === "declined") {
		return {
			path: "refused",
			verdict: "declined",
			id: late.messageId,
			text: `Not sent: the call was stopped, and your parent declined the question (${late.text}).`,
		} satisfies QuestionPath;
	}

	return fromReceipt(late) ?? ({ path: "live", receipt: late } satisfies QuestionPath);
}

export async function askParent(
	recipient: MessageRecipient,
	sender: LetterSender,
	question: { id: string; body: string; replyTo: string | undefined },
	parentGone: () => boolean,
	wait: ReceiptWait = {},
) {
	if (parentGone()) {
		return {
			path: "ask-and-end",
			letter: false,
			messageId: question.id,
			reason: NO_PARENT_PROCESS,
		} satisfies QuestionPath;
	}

	publishLetter(recipient, sender, { kind: "question", body: question.body, replyTo: question.replyTo }, question.id);

	try {
		return await pathOfPublished(recipient, question.id, parentGone, wait);
	} catch (error) {
		let withdrawn = false;

		try {
			withdrawn = withdrawLetter(recipient.inbox, question.id);
		} catch (withdrawError) {
			if (error instanceof Error) error.cause ??= withdrawError;
		}

		if (withdrawn) throw error;

		return { path: "unresolved", messageId: question.id, error } satisfies QuestionPath;
	}
}

export async function lateQuestionPath(recipient: MessageRecipient, id: string) {
	const receipt = await awaitReceipt(recipient, id, { timeoutMs: 0 });

	if (receipt.verdict === "queued") return undefined;

	return asQuestionPath(fromReceipt(receipt) ?? { path: "live", receipt });
}

async function pathOfPublished(recipient: MessageRecipient, id: string, parentGone: () => boolean, wait: ReceiptWait) {
	const receipt = await awaitReceipt(recipient, id, wait);

	if (wait.signal?.aborted) return afterStop(recipient, receipt);
	const decided = fromReceipt(receipt);

	if (decided) return decided;

	if (parentGone() && withdrawLetter(recipient.inbox, receipt.messageId)) {
		return {
			path: "ask-and-end",
			letter: false,
			messageId: receipt.messageId,
			reason: NO_PARENT_PROCESS,
		} satisfies QuestionPath;
	}

	return { path: "live", receipt } satisfies QuestionPath;
}
