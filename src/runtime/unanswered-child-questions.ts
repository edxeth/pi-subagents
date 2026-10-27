/**
 * The questions this session's children asked it and it has not answered yet
 * (ADR 0006, "Questions"; ticket 14). A child that waits for an answer
 * (`subagent_wait_answer`, or an interactive auto-exit child that stays open)
 * must never meet a parent that waits for that child's result: each would
 * wait for the other until the reply deadline. A child's question to a parent
 * in a sync wait already takes the ask-and-end path (`question-intake.ts`);
 * this ledger closes the other order: `subagent_wait` refuses a child whose
 * question this session was shown and has not answered in that child's run.
 *
 * The receiver notes a question when it shows it; the sender clears it when
 * this session sends a letter to that child whose `reply_to` names it. An
 * entry is tied to the child's run by time: a resumed run starts after the
 * question was shown, so an old entry never refuses a wait on it.
 *
 * It lives in a versioned `globalThis` slot, so a `/reload` keeps it.
 * Typebox-free: the child extension graph imports it (a child can be a parent).
 */

interface ShownQuestion {
	questionId: string;
	shownAt: number;
}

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

/** This session sent a letter to `inbox`: a reply to that member's open question answers it. */
export function noteReplySent(inbox: string, replyTo: string | undefined): void {
	if (replyTo !== undefined && ledger().get(inbox)?.questionId === replyTo) ledger().delete(inbox);
}

/** The id of the unanswered question the child at `inbox` asked in its run that started at `runStartedAt`. */
export function unansweredChildQuestion(inbox: string, runStartedAt: number): string | undefined {
	const shown = ledger().get(inbox);

	return shown && shown.shownAt >= runStartedAt ? shown.questionId : undefined;
}
