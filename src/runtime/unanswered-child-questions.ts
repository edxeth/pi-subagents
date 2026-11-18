import { takeReceipt } from "../session/inbox.ts";

interface ShownQuestion {
	questionId: string;
	shownAt: number;
	queuedReplies?: string[];
	droppedReply?: { id: string; reason: string };
}

interface UnansweredQuestion {
	questionId: string;
	replyState: string | undefined;
}

type ReplyVerdict = "accepted" | "queued" | "dropped" | "declined";

declare global {
	var piSubagentsUnansweredChildQuestionsV1: Map<string, ShownQuestion> | undefined;
}

function ledger() {
	return (globalThis.piSubagentsUnansweredChildQuestionsV1 ??= new Map());
}

export function noteChildQuestionShown(
	letter: { id: string; kind: string; from: { inbox: string } },
	relation: string,
) {
	if (relation === "child" && letter.kind === "question") {
		ledger().set(letter.from.inbox, { questionId: letter.id, shownAt: Date.now() });
	}
}

export function noteReplySent(
	inbox: string,
	replyTo: string | undefined,
	reply: { verdict: ReplyVerdict; messageId: string },
) {
	const shown = ledger().get(inbox);

	if (replyTo === undefined || shown?.questionId !== replyTo) return;

	if (reply.verdict === "accepted") ledger().delete(inbox);
	else if (reply.verdict === "queued") shown.queuedReplies = [...(shown.queuedReplies ?? []), reply.messageId];
}

function stillUnansweredAfterLateReceipts(inbox: string, shown: ShownQuestion) {
	const stillQueued: string[] = [];

	for (const id of shown.queuedReplies ?? []) {
		const receipt = takeReceipt(inbox, id);

		if (receipt?.verdict === "accepted") return false;

		if (receipt) shown.droppedReply = { id, reason: receipt.detail };
		else stillQueued.push(id);
	}

	shown.queuedReplies = stillQueued;

	return true;
}

export function unansweredChildQuestion(inbox: string, runStartedAt: number) {
	const shown = ledger().get(inbox);

	if (!shown || shown.shownAt < runStartedAt) return undefined;

	if (!stillUnansweredAfterLateReceipts(inbox, shown)) {
		ledger().delete(inbox);

		return undefined;
	}

	const queued = shown.queuedReplies?.at(-1);
	const dropped = shown.droppedReply;

	if (queued !== undefined)
		return {
			questionId: shown.questionId,
			replyState: `Your reply ${queued} has no receipt yet: the child has not taken it.`,
		} satisfies UnansweredQuestion;

	return {
		questionId: shown.questionId,
		replyState: dropped && `Your reply ${dropped.id} was dropped: ${dropped.reason}.`,
	} satisfies UnansweredQuestion;
}
