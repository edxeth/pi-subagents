/**
 * The questions this session's children asked it and it has not answered yet
 * (ADR 0006, "Questions"; ticket 14). A child that waits for an answer
 * (`subagent_wait_answer`, or an interactive auto-exit child that stays open)
 * must never meet a parent that waits for that child's result: each would
 * wait for the other until the reply deadline. A child's question to a parent
 * in a sync wait already takes the ask-and-end path (`question-intake.ts`);
 * this ledger closes the other order: a wait for a child's result
 * (`wait-result.ts`) refuses a child whose question this session was shown
 * and has not answered in that child's run. A child of a batch can ask before
 * the parent waits for it, because the wait starts after the whole batch launched.
 *
 * The receiver notes a question when it shows it; the entry goes only when
 * the child's receiver accepted a reply whose `reply_to` names it. A reply
 * that came back "queued" is not an answer yet: the child's receiver may still
 * drop it (a rule, a size limit, a duplicate), and its question then stays open.
 * The entry keeps such a reply's id, and the wait check reads the late
 * receipt first: "accepted" removes the entry, "dropped" keeps it with the
 * receiver's reason, and no receipt yet keeps it as well. An entry is tied to
 * the child's run by time: a resumed run starts after the question was shown,
 * so an old entry never refuses a wait on it.
 *
 * It lives in a versioned `globalThis` slot, so a `/reload` keeps it.
 * Typebox-free: the child extension graph imports it (a child can be a parent).
 */

import { takeReceipt } from "../session/inbox.ts";

interface ShownQuestion {
	questionId: string;
	shownAt: number;
	/**
	 * Replies sent to the question that came back "queued" and have no receipt
	 * read yet. Absent in an entry the runtime before this field wrote: a
	 * `/reload` keeps the slot and its entries, which still guard their question.
	 */
	queuedReplies?: string[];
	/** The last queued reply whose late receipt said "dropped", with the receiver's reason. */
	droppedReply?: { id: string; reason: string };
}

/** The child's unanswered question and what became of this session's replies to it. */
export interface UnansweredQuestion {
	questionId: string;
	/** Why the question is still open after a reply, for the refusal text; undefined when no reply went out. */
	replyState: string | undefined;
}

/** The receipt verdicts `sendLetter` reports (`SendReceipt` in `message-sender.ts`). */
type ReplyVerdict = "accepted" | "queued" | "dropped" | "declined";

declare global {
	/** The open questions of this session's children, by the child's inbox. */
	var piSubagentsUnansweredChildQuestionsV1: Map<string, ShownQuestion> | undefined;
}

function ledger(): Map<string, ShownQuestion> {
	return (globalThis.piSubagentsUnansweredChildQuestionsV1 ??= new Map());
}

/** The receiver showed a letter: a child's question is now this session's to answer. */
export function noteChildQuestionShown(
	letter: { id: string; kind: string; from: { inbox: string } },
	relation: string,
): void {
	if (relation === "child" && letter.kind === "question") {
		ledger().set(letter.from.inbox, { questionId: letter.id, shownAt: Date.now() });
	}
}

/**
 * This session sent letter `messageId` to `inbox` and got `verdict`: only an
 * accepted reply to that member's open question answers it; a queued one waits
 * for its late receipt. A dropped reply leaves the question open, and the
 * sender's tool result already showed why.
 */
export function noteReplySent(
	inbox: string,
	replyTo: string | undefined,
	reply: { verdict: ReplyVerdict; messageId: string },
): void {
	const shown = ledger().get(inbox);

	if (replyTo === undefined || shown?.questionId !== replyTo) return;

	if (reply.verdict === "accepted") ledger().delete(inbox);
	else if (reply.verdict === "queued") shown.queuedReplies = [...(shown.queuedReplies ?? []), reply.messageId];
}

/**
 * Read the late receipts of the queued replies to the question of the child at
 * `inbox`, which nobody else reads: the sender stopped waiting for them.
 * Returns false when one was accepted, so the question is answered.
 */
function stillUnansweredAfterLateReceipts(inbox: string, shown: ShownQuestion): boolean {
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

/**
 * The unanswered question the child at `inbox` asked in its run that started
 * at `runStartedAt`, after the late receipts of queued replies to it are read.
 */
export function unansweredChildQuestion(inbox: string, runStartedAt: number): UnansweredQuestion | undefined {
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
		};

	return {
		questionId: shown.questionId,
		replyState: dropped && `Your reply ${dropped.id} was dropped: ${dropped.reason}.`,
	};
}
