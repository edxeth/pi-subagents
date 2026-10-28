import type { MessageRecipient } from "./message-sender.ts";
import type { EnvelopeRelation } from "./tree-view.ts";

/**
 * The open question of this member (ADR 0006, "Questions"; "Flow control":
 * one open question per member). The child's `subagent_message` reserves a
 * question here before it sends anything, so a second question in the same
 * parallel batch is refused and a reply shown while the call still waits for
 * its receipt answers it; the call withdraws the reservation when the
 * question is not sent. The child's receiver marks it answered when it shows
 * a letter from the parent whose `reply_to` names it; the open-question check
 * at a normal end of the run reads it (`src/tools/question-outcome.ts`).
 *
 * Waiting for the answer (ticket 14) reads it too: `subagent_wait_answer` in
 * a background child and the hold of an interactive auto-exit child listen
 * for the answer here, and a question whose run ended unanswered is "ended",
 * so a reply to it that arrives later is marked late (`reply-standing.ts`).
 * While either waits (`waiting`), a letter that is not a note wakes the
 * waiter as a request wakes an idle session: the receiver gives it priority
 * and the background wait ends when it is shown (`wakesAnswerWait`,
 * `onWakeLetter`); the question stays open.
 *
 * It lives in a versioned `globalThis` slot, so a `/reload` of the child
 * keeps it; a new process (a resume) starts with none, because the answer
 * comes in the resume task.
 *
 * Typebox-free: it runs in the child extension graph.
 */

export interface OpenQuestion {
	/** The id of the question's letter: the `reply_to` of its answer. */
	id: string;
	body: string;
	/** When the child asked (epoch ms): its reply deadline counts from here. */
	askedAt: number;
	/** The parent whose receipt is still to come: the question went out with no receipt within the send's wait. */
	queuedAt?: MessageRecipient;
	/** The call that asked was stopped: a late decline or drop records only the verdict and ends no run. */
	stopped?: boolean;
}

interface OpenQuestionSlot {
	open: OpenQuestion | undefined;
	/** Questions this process saw answered, each with the id of the letter that answered it. Absent in a slot from before ticket 14. */
	answered?: Map<string, string>;
	/**
	 * Questions withdrawn because they were not sent or the parent dropped them,
	 * each with the reason when one is known. Absent in a slot from before it existed.
	 */
	withdrawn?: Map<string, string | undefined>;
	/** Questions whose run ended unanswered in this process ("needs input"). */
	ended?: Set<string>;
	/** True while this member waits for the answer: in `subagent_wait_answer`, or as an interactive auto-exit child that stays open for it. */
	waiting?: boolean;
	/** Called when the open question is answered, ended or withdrawn. */
	listeners?: Set<() => void>;
	/** Called when the receiver shows a letter that wakes the waiter (`wakesAnswerWait`). */
	wakeListeners?: Set<(letter: WakeLetter) => void>;
}

/** A letter the receiver showed that wakes a waiting member, as the wait's tool result names it. */
export interface WakeLetter {
	kind: string;
	relation: EnvelopeRelation;
	from: { name: string; agent: string };
}

declare global {
	/** Versioned like `piSubagentsMessageReceiverV1`: the runtimes before and after a reload share it. */
	var piSubagentsOpenQuestionV1: OpenQuestionSlot | undefined;
}

function slot(): OpenQuestionSlot {
	return (globalThis.piSubagentsOpenQuestionV1 ??= { open: undefined });
}

function settle(): void {
	const current = slot();
	current.open = undefined;
	current.waiting = false;

	// A listener that unsubscribes while this runs is safe: a Set skips entries deleted during iteration.
	for (const listener of current.listeners ?? []) listener();
}

export function openQuestion(): OpenQuestion | undefined {
	return slot().open;
}

export function recordOpenQuestion(question: OpenQuestion): void {
	slot().open = question;
}

/**
 * The question `id` was not sent, or the parent dropped it: clear it, unless a
 * reply already answered it or another question replaced it. A wait for its
 * answer ends now, with `reason` when the wait itself learned it: no answer
 * will come.
 */
export function withdrawOpenQuestion(id: string, reason?: string): void {
	if (slot().open?.id !== id) return;
	(slot().withdrawn ??= new Map()).set(id, reason);
	settle();
}

/** Whether question `id` was withdrawn in this process: not sent, or dropped by the parent. */
export function wasWithdrawn(id: string): boolean {
	return slot().withdrawn?.has(id) ?? false;
}

/** Why question `id` was withdrawn, when the wait learned it from a late receipt. */
export function withdrawalReason(id: string): string | undefined {
	return slot().withdrawn?.get(id);
}

/**
 * Question `id` went out with no receipt yet: its late receipt comes from
 * `recipient`. `stopped`: the call that asked was stopped, so the late
 * receipt ends no run.
 */
export function noteQueuedQuestion(id: string, recipient: MessageRecipient, stopped: boolean): void {
	const { open } = slot();

	if (open?.id === id) slot().open = { ...open, queuedAt: recipient, stopped };
}

/** The parent took question `id`: no late receipt is to come. */
export function noteQuestionTaken(id: string): void {
	const { open } = slot();

	if (open?.id === id) slot().open = { id: open.id, body: open.body, askedAt: open.askedAt };
}

/** Another session starts: nothing of the earlier one's questions holds. */
export function forgetOpenQuestion(): void {
	const current = slot();
	current.open = undefined;
	current.waiting = false;
	current.answered = undefined;
	current.withdrawn = undefined;
	current.ended = undefined;
}

/**
 * The run ends with the open question as its outcome (ask and end): a wait for
 * its answer ends now. The question stays open, so a second question in this
 * run is still refused.
 */
export function releaseAnswerWaits(): void {
	// A listener that unsubscribes while this runs is safe: a Set skips entries deleted during iteration.
	for (const listener of slot().listeners ?? []) listener();
}

/** The run ended with the open question unanswered ("needs input"): a reply that comes later is late. */
export function endOpenQuestion(): void {
	const open = slot().open;

	if (!open) return;
	(slot().ended ??= new Set()).add(open.id);
	settle();
}

/** True when this letter is the parent's reply to this member's open question. */
export function answersOpenQuestion(letter: { replyTo: string | undefined }, relation: EnvelopeRelation): boolean {
	const open = slot().open;

	return open !== undefined && relation === "parent" && letter.replyTo === open.id;
}

/**
 * True when showing this letter wakes a member that waits for its answer: the
 * member waits (`waiting`), the letter is not a note (a note never wakes an
 * idle receiver), and it is not the answer, which settles the question
 * instead. A background wait ends and returns the letter's arrival; an idle
 * interactive hold wakes through the receiver's own wake rule. The receiver
 * gives such a letter priority through a full delivery window, as it does the
 * answer: the wait cannot end otherwise.
 */
export function wakesAnswerWait(
	letter: { kind: string; replyTo: string | undefined },
	relation: EnvelopeRelation,
): boolean {
	return slot().waiting === true && letter.kind !== "note" && !answersOpenQuestion(letter, relation);
}

/**
 * The receiver showed a letter: a reply from the parent to the open question
 * answers it; another letter that wakes the waiter (`wakesAnswerWait`) is
 * passed to the wake listeners.
 */
export function noteShownLetter(
	letter: { id: string; kind: string; replyTo: string | undefined; from: { name: string; agent: string } },
	relation: EnvelopeRelation,
): void {
	const open = slot().open;

	if (!open) return;

	if (answersOpenQuestion(letter, relation)) {
		(slot().answered ??= new Map()).set(open.id, letter.id);
		settle();

		return;
	}

	if (!wakesAnswerWait(letter, relation)) return;
	const wake: WakeLetter = { kind: letter.kind, relation, from: letter.from };

	// A listener that unsubscribes while this runs is safe: a Set skips entries deleted during iteration.
	for (const listener of slot().wakeListeners ?? []) listener(wake);
}

/** Call `listener` when the receiver shows a letter that wakes the waiter; returns the unsubscribe. */
export function onWakeLetter(listener: (letter: WakeLetter) => void): () => void {
	const listeners = (slot().wakeListeners ??= new Set());
	listeners.add(listener);

	return () => listeners.delete(listener);
}

/** The id of the letter that answered question `id` in this process, if one did. */
export function answeredBy(id: string): string | undefined {
	return slot().answered?.get(id);
}

/** Whether question `id` ended unanswered in this process. */
export function endedUnanswered(id: string): boolean {
	return slot().ended?.has(id) ?? false;
}

/** Call `listener` once the open question is answered or ended; returns the unsubscribe. */
export function onQuestionSettled(listener: () => void): () => void {
	const listeners = (slot().listeners ??= new Set());
	listeners.add(listener);

	return () => listeners.delete(listener);
}

/**
 * This member waits for the answer: in `subagent_wait_answer`
 * (`src/tools/answer-wait-tool.ts`), or as an interactive auto-exit child
 * that stays open only for it (`src/tools/answer-hold.ts`).
 */
export function setWaitingForAnswer(waiting: boolean): void {
	slot().waiting = waiting;
}

/** The question this member waits for the answer to right now, if it waits (`setWaitingForAnswer`). */
export function awaitedQuestionId(): string | undefined {
	const current = slot();

	return current.waiting === true ? current.open?.id : undefined;
}

/** True when this letter is the answer an idle child stays open for: showing it starts a turn whatever its kind. */
export function answersAwaitedQuestion(letter: { replyTo: string | undefined }, relation: EnvelopeRelation): boolean {
	const current = slot();

	return current.waiting === true && relation === "parent" && letter.replyTo === current.open?.id;
}
